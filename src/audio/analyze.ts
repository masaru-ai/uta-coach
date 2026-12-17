import { detectPitch, hzToMidi } from './pitch'

export interface PitchPoint {
  t: number // 秒
  hz: number | null
  midi: number | null
  clarity: number
  rms: number // そのフレームの音量（0〜1 目安）。抑揚/表現力の採点に使う
}

export interface Contour {
  points: PitchPoint[]
  duration: number
}

const FRAME_SIZE = 2048
const HOP = 1024 // 512→1024。音程バーは十分な密度を保ちつつ、解析フレーム数を半減
const ANALYZE_STEP = 2 // 自己相関の内側ループを1つおきに（計算量を半減、精度はほぼ維持）

// AudioBuffer（モノラル想定・先頭チャンネル使用）から音程の時系列を抽出する（同期・フォールバック用）
export function extractContour(audio: AudioBuffer): Contour {
  const data = audio.getChannelData(0)
  const sr = audio.sampleRate
  const points: PitchPoint[] = []

  for (let start = 0; start + FRAME_SIZE <= data.length; start += HOP) {
    const frame = data.subarray(start, start + FRAME_SIZE)
    const { hz, clarity } = detectPitch(frame as Float32Array, sr, ANALYZE_STEP)
    const t = (start + FRAME_SIZE / 2) / sr
    let sumSq = 0
    for (let i = 0; i < frame.length; i += ANALYZE_STEP) sumSq += frame[i] * frame[i]
    const rms = Math.sqrt(sumSq / (frame.length / ANALYZE_STEP))
    points.push({
      t,
      hz,
      midi: hz ? hzToMidi(hz) : null,
      clarity,
      rms,
    })
  }

  return { points, duration: audio.duration }
}

// 音程解析用にモノラル＆低サンプルレートへ落とす。
// 歌声は〜1100Hz程度なので 16kHz(ナイキスト8kHz)あれば十分。
// 44.1kHz のまま解析すると計算量が約8倍になり「解析中」が長くなるため、ここで軽くする。
const ANALYZE_SR = 16000

export async function resampleMono(audio: AudioBuffer, targetSr = ANALYZE_SR): Promise<AudioBuffer> {
  // すでに十分軽い & モノラルならそのまま
  if (audio.sampleRate <= targetSr && audio.numberOfChannels === 1) return audio
  try {
    const length = Math.max(1, Math.ceil(audio.duration * targetSr))
    const OfflineCtx =
      (window as any).OfflineAudioContext || (window as any).webkitOfflineAudioContext
    const offline = new OfflineCtx(1, length, targetSr) // 出力1ch＝自動でモノラルにダウンミックス
    const src = offline.createBufferSource()
    src.buffer = audio
    src.connect(offline.destination)
    src.start()
    return await offline.startRendering()
  } catch {
    // 一部ブラウザで任意サンプルレートが使えない場合は元のまま解析（遅いが動く）
    return audio
  }
}

// デコード済み AudioBuffer → 解析用に軽量化 → 音程コントゥア。
// 重い自己相関は Web Worker に逃がし、UIを固めずに進捗(onProgress)を返す。
// Worker が使えない環境では同期版にフォールバック。
export async function toContour(
  audio: AudioBuffer,
  onProgress?: (p: number) => void
): Promise<Contour> {
  const light = await resampleMono(audio)
  const data = light.getChannelData(0)
  const sr = light.sampleRate
  const duration = audio.duration

  if (typeof Worker === 'undefined') {
    await new Promise((r) => requestAnimationFrame(() => r(null)))
    return extractContour(light)
  }

  return new Promise<Contour>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./contour.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      // Worker 生成に失敗したら同期版
      resolve(extractContour(light))
      return
    }
    // PCM をコピーして transfer（元 AudioBuffer を壊さない）
    const pcm = new Float32Array(data)
    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data
      if (msg.type === 'progress') {
        onProgress?.(msg.p)
      } else if (msg.type === 'done') {
        worker.terminate()
        resolve({ points: msg.points, duration })
      }
    }
    worker.onerror = (err) => {
      worker.terminate()
      // 失敗時は同期版で救済
      try {
        resolve(extractContour(light))
      } catch {
        reject(err)
      }
    }
    worker.postMessage(
      { pcm, sampleRate: sr, duration, frameSize: FRAME_SIZE, hop: HOP, step: ANALYZE_STEP },
      [pcm.buffer]
    )
  })
}

// Blob を ArrayBuffer に読み込む。FileReader の onprogress で読み取り進捗を返す。
function readArrayBufferWithProgress(
  blob: Blob,
  onProgress?: (p: number) => void
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onprogress = (e) => {
      if (onProgress && e.lengthComputable) onProgress(e.loaded / e.total)
    }
    fr.onload = () => {
      onProgress?.(1)
      resolve(fr.result as ArrayBuffer)
    }
    fr.onerror = () => reject(fr.error)
    fr.readAsArrayBuffer(blob)
  })
}

// 音声ファイル(Blob/File)をデコードして AudioBuffer にする
export async function decodeToBuffer(
  blob: Blob,
  onProgress?: (p: number) => void
): Promise<AudioBuffer> {
  // 高速パス: decodeAudioData（mp3 / m4a / wav や一部の mp4 はこれで一発）
  try {
    // 読み取り(ファイル→メモリ)の進捗を出す
    const arrayBuf = await readArrayBufferWithProgress(blob, onProgress)
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
    try {
      return await ctx.decodeAudioData(arrayBuf)
    } finally {
      ctx.close()
    }
  } catch {
    // フォールバック: 画面録画やスマホ録画などの動画(mov/mp4)は decodeAudioData が
    // 失敗しやすい。<video>で実際に再生し、音声トラックを取り込んで AudioBuffer を作る。
    return captureViaMediaElement(blob, onProgress)
  }
}

// 動画/未対応コンテナを再生しながら音声サンプルを集めて AudioBuffer にする。
// 高速化: 等倍だと曲の長さぶん待つので、CAPTURE_SPEED 倍速で再生して取り込む。
// 速くするとピッチが上がるが、preservesPitch=false にして上がり方を一定にし、
// 取り込んだ波形の「見かけのサンプルレート」を 1/SPEED にすることで、
// 本来の音程・長さに正しく戻す（= 速く取り込んでも解析結果は等倍と同じ）。
const CAPTURE_SPEED = 3

async function captureViaMediaElement(
  blob: Blob,
  onProgress?: (p: number) => void
): Promise<AudioBuffer> {
  const url = URL.createObjectURL(blob)
  const el = document.createElement('video')
  el.src = url
  el.preload = 'auto'
  ;(el as any).playsInline = true

  try {
    await new Promise<void>((resolve, reject) => {
      el.onloadedmetadata = () => resolve()
      el.onerror = () =>
        reject(new Error('このファイルは再生できませんでした（未対応の形式かもしれません）'))
    })

    const duration = isFinite(el.duration) ? el.duration : 0
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
    await ctx.resume().catch(() => {})

    // 倍速再生でもピッチを「素直に」上げる（タイムストレッチさせない）
    el.preservesPitch = false
    ;(el as any).mozPreservesPitch = false
    ;(el as any).webkitPreservesPitch = false
    el.playbackRate = CAPTURE_SPEED

    const source = ctx.createMediaElementSource(el)
    const proc = ctx.createScriptProcessor(4096, 1, 1)
    // スピーカーには出さない（音量0のゲイン経由で destination に繋ぐとノードが動く）
    const silent = ctx.createGain()
    silent.gain.value = 0

    const chunks: Float32Array[] = []
    proc.onaudioprocess = (e) => {
      chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)))
      // currentTime はメディア内の時刻（倍速でも実時間の SPEED 倍速く進む）
      if (onProgress && duration > 0) onProgress(Math.min(1, el.currentTime / duration))
    }

    source.connect(proc)
    proc.connect(silent)
    silent.connect(ctx.destination)

    await new Promise<void>((resolve, reject) => {
      el.onended = () => resolve()
      el.onerror = () => reject(new Error('再生中にエラーが発生しました'))
      el.play().catch((err) =>
        reject(new Error('音声の取り込みを開始できませんでした: ' + (err as Error).message))
      )
    })

    source.disconnect()
    proc.disconnect()
    silent.disconnect()
    proc.onaudioprocess = null

    const total = chunks.reduce((s, c) => s + c.length, 0)
    if (total === 0) {
      await ctx.close()
      throw new Error('音声トラックが見つかりませんでした')
    }
    // SPEED倍速で取り込んだのでピッチは SPEED倍・長さは 1/SPEED。
    // サンプルレートを 1/SPEED として扱うと、音程も長さも本来の値に戻る。
    const effectiveSr = Math.round(ctx.sampleRate / CAPTURE_SPEED)
    const out = ctx.createBuffer(1, total, effectiveSr)
    const data = out.getChannelData(0)
    let off = 0
    for (const c of chunks) {
      data.set(c, off)
      off += c.length
    }
    await ctx.close()
    return out
  } finally {
    URL.revokeObjectURL(url)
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
