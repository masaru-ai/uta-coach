import Anthropic from '@anthropic-ai/sdk'
import type { Comparison, Contour } from './audio/analyze'
import { midiToNoteName } from './audio/pitch'
import type { ScoreResult } from './score'

// =============================================================
// AI 講評＆練習アドバイス（Claude API）
//
// 構成: ブラウザ直叩き。各自の API キーを画面で入力 → localStorage に保存し、
//   dangerouslyAllowBrowser で Anthropic SDK を直接呼ぶ。キーは公開コードには
//   含まれず、その人のブラウザ内にだけ置かれる（個人利用向け）。
//
// 役割分担: 点数は score.ts で確定的に算出する。AI は数値の解釈＝「講評」と
//   「その人向けの練習メニュー」の“文章生成”だけを担当する（点数は作らせない）。
//
// プロンプトキャッシュ: 変化しない system プロンプト（採点観点・口調ルール）を
//   先頭の固定プレフィックスに置き cache_control を付ける。各回で変わる解析数値は
//   user メッセージ側に置く。※ Opus のキャッシュ最小長(4096tok)に満たない場合は
//   自動では効かないが、伸びたときに効くよう正しい順序にしてある。
// =============================================================

const KEY_STORAGE = 'uta-coach-api-key'

export function getApiKey(): string {
  try {
    const stored = localStorage.getItem(KEY_STORAGE)
    if (stored) return stored
  } catch {
    /* ignore */
  }
  // ローカル開発用のフォールバック: uta-coach/.env.local に
  //   VITE_ANTHROPIC_API_KEY=sk-ant-... と書いておくと、画面入力なしで使える。
  // ※ .env.local は gitignore 済み。※ この値で本番ビルドするとバンドルに埋まるので公開配布はしないこと。
  const envKey = (import.meta as any).env?.VITE_ANTHROPIC_API_KEY
  return typeof envKey === 'string' ? envKey : ''
}

export function setApiKey(key: string): void {
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key)
    else localStorage.removeItem(KEY_STORAGE)
  } catch {
    /* ignore */
  }
}

export function hasApiKey(): boolean {
  return getApiKey().length > 0
}

export interface AiAdvice {
  commentary: string // 講評（2〜3文）
  tendencies: string[] // 今回の歌の傾向
  drills: string[] // その人向けの練習メニュー
  recommendedKeyShift: number // 今のキーからさらに上げ下げすべき半音数（-=下げる, +=上げる, 0=今のままでOK）
  keyReason: string // キー推奨の理由（1文）
}

// お手本に対して、ユーザーが音域のどこで苦しんでいるかを分析し、
// AIが「キーをどれだけ上げ下げすべきか」を判断できる材料を作る。
function registerAnalysis(user: Contour, ref: Contour) {
  const refPts = ref.points.filter((p) => p.midi != null) as Required<Contour['points']>
  const userPts = user.points.filter((p) => p.midi != null)
  if (refPts.length < 5) return null

  const refMidis = refPts.map((p) => p.midi as number)
  const userMidis = userPts.map((p) => p.midi as number)
  const refMin = Math.min(...refMidis)
  const refMax = Math.max(...refMidis)
  const span = Math.max(1, refMax - refMin)
  const highThresh = refMax - span * 0.25 // 上位25%を「高音域」
  const lowThresh = refMin + span * 0.25 // 下位25%を「低音域」

  const nearestUserMidi = (t: number): number | null => {
    let best: number | null = null
    let bestDt = Infinity
    for (const up of userPts) {
      const dt = Math.abs(up.t - t)
      if (dt < bestDt) {
        bestDt = dt
        best = up.midi as number
      }
      if (up.t > t + 0.3) break
    }
    return bestDt <= 0.3 ? best : null
  }

  let highN = 0
  let highFlat = 0 // 高音でフラット/オクターブ下に逃げた回数
  let lowN = 0
  let lowStrain = 0 // 低音で届かず上ずった/かすれた回数（届かない=大きくシャープ or 無声）
  for (const rp of refPts) {
    const m = rp.midi as number
    if (m >= highThresh) {
      highN++
      const u = nearestUserMidi(rp.t)
      if (u == null || u - m < -1.2) highFlat++ // 届かず下がる/声が出ない
    } else if (m <= lowThresh) {
      lowN++
      const u = nearestUserMidi(rp.t)
      if (u == null || u - m > 1.2) lowStrain++ // 低音が出せず上ずる/無声
    }
  }

  return {
    お手本の音域: `${midiToNoteName(Math.round(refMin))}〜${midiToNoteName(Math.round(refMax))}`,
    あなたが出せた音域:
      userMidis.length > 0
        ? `${midiToNoteName(Math.round(Math.min(...userMidis)))}〜${midiToNoteName(Math.round(Math.max(...userMidis)))}`
        : '(ほぼ無声)',
    高音で届かなかった割合: highN ? Math.round((highFlat / highN) * 100) : 0,
    低音が出せなかった割合: lowN ? Math.round((lowStrain / lowN) * 100) : 0,
  }
}

const SYSTEM_PROMPT = `あなたは経験豊富で面倒見のよいボーカルコーチです。カラオケ採点アプリのユーザーに、今回の歌唱の「講評」と「次の練習メニュー」を日本語で返します。

守ること:
- 温かく前向きな口調。まず良かった点に触れ、次に伸びしろを具体的に示す。
- 必ず与えられた数値データ（音程・安定性・各採点項目など）に基づいて書く。数値を作ったり、点数自体を言い換えて断定したりしない。
- 専門用語は噛み砕く。精神論ではなく、今日からできる具体的な行動を書く。
- commentary は2〜3文。tendencies は2〜4個、drills は2〜4個。各項目は1〜2文で簡潔に。
- セント(¢)やHzなどの単位はそのまま使ってよいが、必ず意味が伝わるように書く。

キー（高さ）の推奨:
- recommendedKeyShift は「“今歌ったキー”からさらに何半音ずらすと、この人が一番気持ちよく歌えるか」を表す整数。負=下げる / 正=上げる / 0=今のままでよい。目安は -7〜+7。
- 判断材料: 「高音で届かなかった割合」が高い、または全体にフラット（高さの偏りが大きくマイナス）なら下げる。「低音が出せなかった割合」が高いなら上げる。どちらも低く音程も合っているなら 0。
- 無理に動かさない。迷ったら小さめ（±1〜2）か 0。keyReason に理由を日本語で1文。`

// 構造化出力スキーマ（JSON以外を返させない）
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    commentary: { type: 'string' },
    tendencies: { type: 'array', items: { type: 'string' } },
    drills: { type: 'array', items: { type: 'string' } },
    recommendedKeyShift: { type: 'integer' },
    keyReason: { type: 'string' },
  },
  required: ['commentary', 'tendencies', 'drills', 'recommendedKeyShift', 'keyReason'],
} as const

export async function generateAiAdvice(
  cmp: Comparison,
  score: ScoreResult,
  songName: string,
  user: Contour,
  ref: Contour,
  currentKeyShift: number
): Promise<AiAdvice> {
  const apiKey = getApiKey()
  if (!apiKey) throw new Error('APIキーが未設定です')

  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true })

  // 各回で変わる解析結果だけを user 側に。読みやすいよう要約した JSON を渡す。
  const payload = {
    曲名: songName || '(不明)',
    今歌ったキー: currentKeyShift === 0 ? '原曲キー' : `原曲から${currentKeyShift > 0 ? '+' : ''}${currentKeyShift}半音`,
    採点モード: score.modeLabel,
    総合点: score.total,
    採点項目: score.items.map((it) => ({
      項目: it.label,
      点数: it.value,
      ...(it.detail ? { 補足: it.detail } : {}),
    })),
    音程の平均ズレセント: Math.round(cmp.meanAbsCents),
    高さの偏りセント: Math.round(cmp.meanSignedCents), // +でシャープ -でフラット
    本家と合致した割合パーセント: Math.round(cmp.inTuneRatio * 100),
    比較できたフレーム数: cmp.comparedFrames,
    音域分析: registerAnalysis(user, ref),
  }

  const res = await client.messages.create({
    model: 'claude-opus-4-8',
    max_tokens: 1024,
    thinking: { type: 'disabled' },
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: SCHEMA },
    },
    system: [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      {
        role: 'user',
        content:
          '次の歌唱データをもとに、講評と練習メニューを返してください。\n' +
          JSON.stringify(payload, null, 2),
      },
    ],
  } as Anthropic.MessageCreateParamsNonStreaming)

  const textBlock = res.content.find((b) => b.type === 'text')
  const text = textBlock && 'text' in textBlock ? textBlock.text : ''
  const parsed = JSON.parse(text) as AiAdvice
  const ks = Number(parsed.recommendedKeyShift)
  return {
    commentary: parsed.commentary ?? '',
    tendencies: Array.isArray(parsed.tendencies) ? parsed.tendencies : [],
    drills: Array.isArray(parsed.drills) ? parsed.drills : [],
    recommendedKeyShift: Number.isFinite(ks) ? Math.max(-12, Math.min(12, Math.round(ks))) : 0,
    keyReason: parsed.keyReason ?? '',
  }
}
