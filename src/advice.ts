import type { Comparison } from './audio/analyze'

export interface Advice {
  summary: string
  tendencies: string[]
  drills: string[]
}

// 解析指標から「傾向」と「個人向け練習メニュー」を組み立てる。
// いまはルールベース。将来 Claude API に差し替えやすいよう、
// 入力(Comparison)→出力(Advice) の形を固定している。
export function makeAdvice(c: Comparison): Advice {
  const tendencies: string[] = []
  const drills: string[] = []

  if (c.comparedFrames < 10) {
    return {
      summary: '比較できた区間が少なめです。本家音源と同じ箇所を、最後まで歌って録音してみましょう。',
      tendencies: ['解析データが不足しています'],
      drills: ['静かな場所で、マイクに近づいて録り直してみてください'],
    }
  }

  // 1) 全体の正確さ
  const inTunePct = Math.round(c.inTuneRatio * 100)
  let grade: string
  if (c.meanAbsCents < 25) grade = 'とても正確'
  else if (c.meanAbsCents < 50) grade = 'おおむね正確'
  else if (c.meanAbsCents < 90) grade = 'ズレが目立つ'
  else grade = '大きくズレている'

  // 2) フラット/シャープの癖
  if (c.meanSignedCents < -25) {
    tendencies.push(`全体に音程が低め（フラット）です。平均で約 ${Math.abs(Math.round(c.meanSignedCents))} セント下がっています。`)
    drills.push('出だしの音を「少し高めに当てる」意識で。鼻歌で音程を先に鳴らしてから歌い出す練習が効きます。')
    drills.push('ロングトーン：本家の1フレーズを、ピアノ/アプリの基準音に合わせて伸ばし続ける（1音20秒×5本）。')
  } else if (c.meanSignedCents > 25) {
    tendencies.push(`全体に音程が高め（シャープ）です。平均で約 ${Math.round(c.meanSignedCents)} セント上がっています。`)
    drills.push('力みで上ずりやすい状態です。肩の力を抜き、息を吐き切るように歌うと下がって合いやすくなります。')
    drills.push('サビなど高い所だけ、半分の音量でなぞる練習をしてから本番の声量に戻してみましょう。')
  } else {
    tendencies.push('フラット/シャープの偏りは小さく、狙った高さに当てられています。')
  }

  // 3) 安定性（ピッチの揺れ）
  if (c.userStability > 1.5) {
    tendencies.push('同じ音を伸ばす時に音程が揺れやすい傾向があります。')
    drills.push('ロングトーン＋録音チェック：1音を10秒、揺れずに伸ばせるか毎回録って確認。腹式呼吸で息の量を一定に。')
  } else if (c.userStability > 0) {
    tendencies.push('ロングトーンの音程はかなり安定しています。')
  }

  // 4) 合致率
  if (inTunePct >= 70) {
    tendencies.push(`本家と「半音の半分以内」で合っていた区間が ${inTunePct}% ありました。`)
  } else {
    tendencies.push(`本家とぴったり合っていた区間は ${inTunePct}% でした。まずは苦手な1フレーズから。`)
    drills.push('曲を4小節ずつに区切り、1ブロックずつ本家と交互に歌って合わせる「追いかけ練習」。')
  }

  const summary = `今回の歌は「${grade}」でした（平均ズレ 約${Math.round(c.meanAbsCents)}セント / 合致率 ${inTunePct}%）。`

  // 重複を避けて最大5件に絞る
  return {
    summary,
    tendencies: dedupe(tendencies).slice(0, 5),
    drills: dedupe(drills).slice(0, 5),
  }
}

function dedupe(xs: string[]): string[] {
  return Array.from(new Set(xs))
}
