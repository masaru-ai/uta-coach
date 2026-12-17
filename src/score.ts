import type { Contour, PitchPoint, Comparison } from './audio/analyze'

// =============================================================
// カラオケ採点（JOYSOUND 風 / DAM 風）
//
// ※ 重要: JOYSOUND も DAM も本物の採点アルゴリズムは非公開です。
//   ここで出すのは「それぞれの機種“風”の独自判定」であり、
//   実機の点数とは一致しません。画面にもその旨を明記しています。
//
// 設計: まず歌(ユーザーのコントゥア+本家との比較)から素メトリクスを
//   すべて算出し、モードごとに「表示・集計する採点項目の種類」を切り替える。
//   点数の重み付けロジックは両モード共通（音程を重めにした加重平均）。
// =============================================================

export type ScoringMode = 'joysound' | 'dam'

export interface ScoreItem {
  key: string
  label: string
  value: number // 0〜100
  detail?: string // 例: "しゃくり 5回"
}

export interface ScoreResult {
  mode: ScoringMode
  modeLabel: string
  total: number // 0〜100（小数1桁）
  items: ScoreItem[]
}

export const MODE_LABELS: Record<ScoringMode, string> = {
  joysound: 'JOYSOUND 風',
  dam: 'DAM 風',
}

// --- 採点の素メトリクス（0〜100 と回数） ---
interface RawMetrics {
  pitch: number // 音程の正確さ
  stability: number // 音程の安定（ロングトーンの揺れの少なさ）
  longTone: number // ロングトーンの質
  longToneCount: number
  vibrato: number // ビブラートの質
  vibratoCount: number
  expression: number // 抑揚（音量の起伏）
  rhythm: number // リズム（本家との出だしの合い方）
  shakuriCount: number // しゃくり（出だしで下から当てる）
  kobushiCount: number // こぶし（音程の瞬間的な揺らし）
  fallCount: number // フォール（語尾で下げる）
}

const clamp = (x: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, x))

// 連続して有声なフレームのまとまり（＝おおよそ1つのロングトーン/音）に分割
interface Run {
  points: PitchPoint[]
  start: number
  end: number
  dur: number
}

function voicedRuns(c: Contour, minFrames = 3): Run[] {
  const runs: Run[] = []
  let cur: PitchPoint[] = []
  for (const p of c.points) {
    if (p.midi != null) {
      cur.push(p)
    } else if (cur.length) {
      if (cur.length >= minFrames) runs.push(toRun(cur))
      cur = []
    }
  }
  if (cur.length >= minFrames) runs.push(toRun(cur))
  return runs
}

function toRun(points: PitchPoint[]): Run {
  const start = points[0].t
  const end = points[points.length - 1].t
  return { points, start, end, dur: end - start }
}

function mean(xs: number[]): number {
  if (!xs.length) return 0
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length)
}

// 移動平均を引いた「揺れ」成分（半音単位）を取り出す
function detrend(midis: number[], win = 5): number[] {
  const out: number[] = []
  for (let i = 0; i < midis.length; i++) {
    let s = 0
    let n = 0
    for (let j = Math.max(0, i - win); j <= Math.min(midis.length - 1, i + win); j++) {
      s += midis[j]
      n++
    }
    out.push(midis[i] - s / n)
  }
  return out
}

function computeRaw(user: Contour, comparison: Comparison): RawMetrics {
  // 1) 音程: 本家と±50セント以内に収まった割合をベースに、平均ズレで微調整
  const inTunePct = comparison.inTuneRatio * 100
  const maePenalty = Math.max(0, (comparison.meanAbsCents - 25) * 0.3)
  const pitch = clamp(inTunePct - maePenalty)

  const runs = voicedRuns(user)
  const longRuns = runs.filter((r) => r.dur >= 0.8)

  // 2) 安定性: 各ロングトーン内の「揺れ」の小ささ（セント）
  const wobbles: number[] = []
  for (const r of longRuns) {
    const midis = r.points.map((p) => p.midi!) // 有声のみ
    const w = stdev(detrend(midis)) * 100 // セント
    wobbles.push(w)
  }
  const avgWobble = wobbles.length ? mean(wobbles) : 45
  const stability = clamp(100 - (avgWobble - 10) * 1.6)

  // 3) ロングトーン: 0.8秒以上伸ばせた音の多さ＋その安定
  const longToneCount = longRuns.length
  const longTone = longToneCount === 0 ? 45 : clamp(55 + longToneCount * 4 - (avgWobble - 10) * 1.2)

  // 4) ビブラート: 0.6秒以上の音で 4〜8Hz の規則的な揺れがあるか
  let vibratoCount = 0
  const vibQuality: number[] = []
  for (const r of runs) {
    if (r.dur < 0.6) continue
    const midis = r.points.map((p) => p.midi!)
    const d = detrend(midis, 7)
    const amp = stdev(d) * 100 // セント
    const freq = estimateFreq(d, r.dur)
    if (freq >= 4 && freq <= 8 && amp >= 15 && amp <= 150) {
      vibratoCount++
      // 振幅30〜80セント・周波数5.5Hz前後を理想として質を採点
      const ampQ = 100 - Math.abs(amp - 55) * 1.1
      const freqQ = 100 - Math.abs(freq - 5.5) * 12
      vibQuality.push(clamp((ampQ + freqQ) / 2))
    }
  }
  const vibrato = vibratoCount === 0 ? 50 : clamp(mean(vibQuality) * 0.6 + Math.min(vibratoCount, 6) * 6 + 20)

  // 5) 抑揚: 有声フレームの音量のダイナミクス（強弱の幅）
  const expression = expressionScore(user)

  // 6) しゃくり / フォール / こぶし（ロングラン内の形から検出）
  let shakuriCount = 0
  let fallCount = 0
  let kobushiCount = 0
  for (const r of runs) {
    const midis = r.points.map((p) => p.midi!)
    if (midis.length < 4) continue
    // しゃくり: 出だしの ~180ms で下から 60セント以上上がって安定
    const head = midis.slice(0, Math.min(midis.length, 16))
    if (head.length >= 4) {
      const rise = (head[Math.min(head.length - 1, 12)] - head[0]) * 100
      const settleVar = stdev(midis.slice(Math.floor(midis.length / 2))) * 100
      if (rise >= 60 && settleVar < 60) shakuriCount++
    }
    // フォール: 語尾の ~180ms で 80セント以上下がって切れる
    const tail = midis.slice(Math.max(0, midis.length - 16))
    if (tail.length >= 4) {
      const drop = (tail[0] - tail[tail.length - 1]) * 100
      if (drop >= 80) fallCount++
    }
    // こぶし: 中間で 80セント以上の瞬間的な山（上がって戻る）
    for (let i = 2; i < midis.length - 2; i++) {
      const bump = (midis[i] - (midis[i - 2] + midis[i + 2]) / 2) * 100
      if (bump >= 80) {
        kobushiCount++
        i += 4 // 同じ山を二重に数えない
      }
    }
  }

  // 7) リズムは本家コントゥアが要るので scoreSong 側で算出して埋める
  return {
    pitch,
    stability,
    longTone,
    longToneCount,
    vibrato,
    vibratoCount,
    expression,
    rhythm: 0,
    shakuriCount,
    kobushiCount,
    fallCount,
  }
}

// 音量のダイナミクスから抑揚を採点
function expressionScore(user: Contour): number {
  const rmsVals = user.points.filter((p) => p.midi != null && p.rms > 0).map((p) => p.rms)
  if (rmsVals.length < 10) return 50
  const sorted = [...rmsVals].sort((a, b) => a - b)
  const p10 = sorted[Math.floor(sorted.length * 0.1)]
  const p90 = sorted[Math.floor(sorted.length * 0.9)]
  if (p90 <= 0) return 50
  // 強弱の幅をデシベルで評価（6dB→控えめ, 18dB→豊か）
  const rangeDb = 20 * Math.log10(p90 / Math.max(p10, p90 / 1000))
  return clamp(((rangeDb - 6) / 12) * 60 + 45)
}

// 本家との「出だしタイミング」の合致でリズムを採点
function rhythmScore(user: Contour, ref: Contour): number {
  const uRuns = voicedRuns(user).map((r) => r.start)
  const rRuns = voicedRuns(ref).map((r) => r.start)
  if (uRuns.length < 2 || rRuns.length < 2) return 70
  const offsets: number[] = []
  for (const us of uRuns) {
    let best = Infinity
    for (const rs of rRuns) {
      const dt = Math.abs(us - rs)
      if (dt < best) best = dt
    }
    if (best < 0.6) offsets.push(best)
  }
  if (!offsets.length) return 60
  const avgMs = mean(offsets) * 1000
  // 平均50ms以内→満点近く, 250msで50点
  return clamp(100 - Math.max(0, avgMs - 50) * 0.25)
}

// 揺れ成分のゼロ交差からおおよその周波数(Hz)を推定
function estimateFreq(detrended: number[], durSec: number): number {
  if (durSec <= 0) return 0
  let crossings = 0
  for (let i = 1; i < detrended.length; i++) {
    if ((detrended[i - 1] <= 0 && detrended[i] > 0) || (detrended[i - 1] >= 0 && detrended[i] < 0)) {
      crossings++
    }
  }
  return crossings / 2 / durSec
}

// --- モードごとの採点項目の組み立て ---

function joysoundItems(r: RawMetrics): ScoreItem[] {
  const techScore = clamp(
    40 + Math.min(r.shakuriCount, 8) * 4 + Math.min(r.kobushiCount, 8) * 3 + Math.min(r.fallCount, 6) * 4 + Math.min(r.vibratoCount, 5) * 4
  )
  return [
    { key: 'pitch', label: '音程', value: r.pitch },
    { key: 'expression', label: '抑揚', value: r.expression },
    { key: 'longTone', label: 'ロングトーン', value: r.longTone, detail: `${r.longToneCount}回` },
    {
      key: 'technique',
      label: 'テクニック',
      value: techScore,
      detail: `しゃくり${r.shakuriCount} こぶし${r.kobushiCount} フォール${r.fallCount}`,
    },
    { key: 'stability', label: '安定性', value: r.stability },
  ]
}

function damItems(r: RawMetrics): ScoreItem[] {
  return [
    { key: 'pitch', label: '音程', value: r.pitch },
    { key: 'stability', label: '安定性', value: r.stability },
    {
      key: 'vibLong',
      label: 'ビブラート＆ロングトーン',
      value: clamp((r.vibrato + r.longTone) / 2),
      detail: `ビブラート${r.vibratoCount}回`,
    },
    {
      key: 'expression',
      label: '表現力',
      value: clamp(r.expression * 0.6 + Math.min(r.shakuriCount + r.kobushiCount + r.fallCount, 12) * 3.3),
    },
    { key: 'rhythm', label: 'リズム', value: r.rhythm },
  ]
}

// 音程を重め(×2)にした加重平均で総合点を出す（両モード共通ロジック）
function totalFromItems(items: ScoreItem[]): number {
  let sum = 0
  let w = 0
  for (const it of items) {
    const weight = it.key === 'pitch' ? 2 : 1
    sum += it.value * weight
    w += weight
  }
  return Math.round((sum / w) * 10) / 10
}

export function scoreSong(
  user: Contour,
  ref: Contour,
  comparison: Comparison,
  mode: ScoringMode
): ScoreResult {
  const raw = computeRaw(user, comparison)
  raw.rhythm = rhythmScore(user, ref)
  const items = (mode === 'joysound' ? joysoundItems(raw) : damItems(raw)).map((it) => ({
    ...it,
    value: Math.round(it.value * 10) / 10,
  }))
  return {
    mode,
    modeLabel: MODE_LABELS[mode],
    total: totalFromItems(items),
    items,
  }
}
