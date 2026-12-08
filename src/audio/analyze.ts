import { detectPitch, hzToMidi } from './pitch'

export interface PitchPoint {
  t: number // 秒
  hz: number | null
  midi: number | null
  clarity: number
}

export interface Contour {
  points: PitchPoint[]
  duration: number
}

const FRAME_SIZE = 2048
const HOP = 512

// AudioBuffer（モノラル想定・先頭チャンネル使用）から音程の時系列を抽出する
export function extractContour(audio: AudioBuffer): Contour {
  const data = audio.getChannelData(0)
  const sr = audio.sampleRate
  const points: PitchPoint[] = []

  for (let start = 0; start + FRAME_SIZE <= data.length; start += HOP) {
    const frame = data.subarray(start, start + FRAME_SIZE)
    const { hz, clarity } = detectPitch(frame as Float32Array, sr)
    const t = (start + FRAME_SIZE / 2) / sr
    points.push({
      t,
      hz,
      midi: hz ? hzToMidi(hz) : null,
      clarity,
    })
  }

  return { points, duration: audio.duration }
}

// 音声ファイル(Blob/File)をデコードして AudioBuffer にする
export async function decodeToBuffer(blob: Blob): Promise<AudioBuffer> {
  const arrayBuf = await blob.arrayBuffer()
  const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
  try {
    return await ctx.decodeAudioData(arrayBuf)
  } finally {
    ctx.close()
  }
}

// --- 2つのコントゥアを比較してズレの指標を計算する ---

export interface Comparison {
  // 有声同士で重なったフレームでの平均絶対ズレ（セント, 100セント=半音）
  meanAbsCents: number
  // ズレの符号つき平均（+はシャープ寄り, -はフラット寄り）
  meanSignedCents: number
  // 音程がどれだけ安定しているか（自分の声のmidiの標準偏差, 半音単位）
  userStability: number
  // 本家に対して「±50セント以内」に収まったフレームの割合(0〜1)
  inTuneRatio: number
  // 比較できたフレーム数
  comparedFrames: number
  // 各時刻でのズレ（可視化用）。cents は null=比較不可
  diffs: { t: number; cents: number | null }[]
}

export function compareContours(user: Contour, ref: Contour): Comparison {
  const refPoints = ref.points
  const diffs: { t: number; cents: number | null }[] = []
  const absList: number[] = []
  const signedList: number[] = []
  const userMidis: number[] = []

  for (const up of user.points) {
    if (up.midi != null) userMidis.push(up.midi)

    if (up.midi == null) {
      diffs.push({ t: up.t, cents: null })
      continue
    }
    // 本家側で時間的に最も近いフレームを探す
    const rp = nearestVoiced(refPoints, up.t)
    if (!rp || rp.midi == null) {
      diffs.push({ t: up.t, cents: null })
      continue
    }
    // オクターブ違いを吸収（±12半音の倍数を無視して最も近い所に寄せる）
    let semitoneDiff = up.midi - rp.midi
    while (semitoneDiff > 6) semitoneDiff -= 12
    while (semitoneDiff < -6) semitoneDiff += 12
    const cents = semitoneDiff * 100
    diffs.push({ t: up.t, cents })
    absList.push(Math.abs(cents))
    signedList.push(cents)
  }

  const meanAbsCents = mean(absList)
  const meanSignedCents = mean(signedList)
  const inTune = absList.filter((c) => c <= 50).length
  const inTuneRatio = absList.length ? inTune / absList.length : 0

  return {
    meanAbsCents,
    meanSignedCents,
    userStability: stdev(userMidis),
    inTuneRatio,
    comparedFrames: absList.length,
    diffs,
  }
}

function nearestVoiced(points: PitchPoint[], t: number): PitchPoint | null {
  // 単純な線形探索（フレーム数は数千程度なので十分）
  let best: PitchPoint | null = null
  let bestDt = Infinity
  for (const p of points) {
    if (p.midi == null) continue
    const dt = Math.abs(p.t - t)
    if (dt < bestDt) {
      bestDt = dt
      best = p
    }
    if (p.t > t + 0.2) break // これ以上離れたら打ち切り
  }
  // 200ms 以上ずれているなら比較対象なしとみなす
  if (bestDt > 0.2) return null
  return best
}

function mean(xs: number[]): number {
  if (!xs.length) return 0
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  const v = xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length
  return Math.sqrt(v)
}
