// 単一フレームの基本周波数(Hz)を推定する。
// McLeod Pitch Method (MPM) を簡略化した正規化自己相関ベースの実装。
// 歌声(およそ 70Hz〜1000Hz)を想定。無声/雑音のフレームは null を返す。

export interface PitchResult {
  hz: number | null
  clarity: number // 0〜1。周期性の強さ。母音でははっきり高く、無音/子音では低い。
}

// step: 自己相関の内側ループを何サンプルおきに計算するか（1=全部, 2=半分…）。
// 全曲の一括解析では step=2 程度で十分な精度を保ちつつ計算量を減らせる。
// acf/norm は同じ間引きで割らずに比にするため、step を変えても比は保たれる。
export function detectPitch(buf: Float32Array, sampleRate: number, step = 1): PitchResult {
  const n = buf.length

  // 音量が小さすぎるフレームは無声とみなす（RMSしきい値）
  let rms = 0
  for (let i = 0; i < n; i++) rms += buf[i] * buf[i]
  rms = Math.sqrt(rms / n)
  if (rms < 0.01) return { hz: null, clarity: 0 }

  // 正規化差分関数 (NSDF) を計算
  const maxLag = Math.floor(sampleRate / 70) // 70Hz 相当まで探索
  const minLag = Math.floor(sampleRate / 1000) // 1000Hz 相当まで
  const nsdf = new Float32Array(maxLag + 1)

  for (let lag = minLag; lag <= maxLag; lag++) {
    let acf = 0
    let norm = 0
    for (let i = 0; i < n - lag; i += step) {
      acf += buf[i] * buf[i + lag]
      norm += buf[i] * buf[i] + buf[i + lag] * buf[i + lag]
    }
    nsdf[lag] = norm > 0 ? (2 * acf) / norm : 0
  }

  // NSDF のピーク（正の領域の山の頂点）を集める
  const peaks: number[] = []
  let pos = minLag
  // 最初の負→正のゼロ交差まで進める
  while (pos <= maxLag && nsdf[pos] > 0) pos++
  while (pos <= maxLag) {
    if (nsdf[pos] > 0) {
      // 正の山に入った。山の頂点を探す
      let maxLagLocal = pos
      while (pos <= maxLag && nsdf[pos] > 0) {
        if (nsdf[pos] > nsdf[maxLagLocal]) maxLagLocal = pos
        pos++
      }
      peaks.push(maxLagLocal)
    } else {
      pos++
    }
  }

  if (peaks.length === 0) return { hz: null, clarity: 0 }

  // 最大ピーク値 × しきい係数 を超える最初のピークを採用（オクターブ誤りを防ぐ）
  let highest = 0
  for (const p of peaks) if (nsdf[p] > highest) highest = nsdf[p]
  const threshold = highest * 0.9

  let chosen = peaks[0]
  for (const p of peaks) {
    if (nsdf[p] >= threshold) {
      chosen = p
      break
    }
  }

  const clarity = nsdf[chosen]
  if (clarity < 0.5) return { hz: null, clarity }

  // 放物線補間でピーク位置を小数精度に
  const refined = parabolicRefine(nsdf, chosen)
  const hz = sampleRate / refined
  if (hz < 70 || hz > 1100) return { hz: null, clarity }

  return { hz, clarity }
}

function parabolicRefine(arr: Float32Array, i: number): number {
  if (i <= 0 || i >= arr.length - 1) return i
  const a = arr[i - 1]
  const b = arr[i]
  const c = arr[i + 1]
  const denom = a - 2 * b + c
  if (denom === 0) return i
  return i + (0.5 * (a - c)) / denom
}

// Hz → MIDIノート番号（小数）。音程の「ズレ」を半音/セント単位で扱うため。
export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440)
}

export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

export function midiToNoteName(midi: number): string {
  const rounded = Math.round(midi)
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12]
  const octave = Math.floor(rounded / 12) - 1
  return `${name}${octave}`
}
