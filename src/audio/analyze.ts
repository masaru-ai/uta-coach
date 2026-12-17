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
const HOP = 1024
const ANALYZE_STEP = 2
const ANALYZE_SR = 16000 // 歌声は〜1100Hz。16kHzに落として計算量を大幅削減

// AudioBuffer（モノラル想定・先頭チャンネル使用）から音程の時系列を抽出する（同期・フォールバック）
export function extractContour(audio: AudioBuffer): Contour {
  const data = audio.getChannelData(0)
  const sr = audio.sampleRate
  const points: PitchPoint[] = []

  for (let start = 0; start + FRAME_SIZE <= data.length; start += HOP) {
    const frame = data.subarray(start, start + FRAME_SIZE)
    const { hz, clarity } = detectPitch(frame as Float32Array, sr, ANALYZE_STEP)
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

// 解析用にモノラル＆16kHzへ落とす（速くするため）
async function resampleMono(audio: AudioBuffer, targetSr = ANALYZE_SR): Promise<AudioBuffer> {
  if (audio.sampleRate <= targetSr && audio.numberOfChannels === 1) return audio
  try {
    const length = Math.max(1, Math.ceil(audio.duration * targetSr))
    const OfflineCtx = (window as any).OfflineAudioContext || (window as any).webkitOfflineAudioContext
    const offline = new OfflineCtx(1, length, targetSr)
    const src = offline.createBufferSource()
    src.buffer = audio
    src.connect(offline.destination)
    src.start()
    return await offline.startRendering()
  } catch {
    return audio
  }
}

// デコード済み AudioBuffer → 軽量化 → 音程コントゥア。
// 重い自己相関は Web Worker に逃がし、UIを固めず進捗(onProgress 0〜1)を返す。
export async function toContour(
  audio: AudioBuffer,
  onProgress?: (p: number) => void
): Promise<Contour> {
  const light = await resampleMono(audio)
  const data = light.getChannelData(0)
  const sr = light.sampleRate
  const duration = audio.duration

  if (typeof Worker === 'undefined') {
    return extractContour(light)
  }

  return new Promise<Contour>((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./contour.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      resolve(extractContour(light))
      return
    }
    const pcm = new Float32Array(data) // コピーして transfer（元を壊さない）
    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data
      if (msg.type === 'progress') onProgress?.(msg.p)
      else if (msg.type === 'done') {
        worker.terminate()
        resolve({ points: msg.points, duration })
      }
    }
    worker.onerror = () => {
      worker.terminate()
      resolve(extractContour(light))
    }
    worker.postMessage(
      { pcm, sampleRate: sr, frameSize: FRAME_SIZE, hop: HOP, step: ANALYZE_STEP },
      [pcm.buffer]
    )
  })
}

// 音声ファイル(Blob/File)をデコードして AudioBuffer にする
export async function decodeToBuffer(
  blob: Blob,
  onProgress?: (p: number) => void
): Promise<AudioBuffer> {
  const isVideo = !!blob.type && blob.type.startsWith('video')

  async function viaDecode(): Promise<AudioBuffer> {
    const arrayBuf = await blob.arrayBuffer()
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
    try {
      return await ctx.decodeAudioData(arrayBuf)
    } finally {
      ctx.close()
    }
  }

  // 画面録画など動画(mov/mp4)は decodeAudioData が失敗しやすい。しかも先に失敗する decode を
  // 挟むと iOS では「タップ直後だけ許される再生」の権限が切れて <video> を再生できなくなる。
  // そこで動画は最初から <video> 再生で取り込む（ダメなら decode にフォールバック）。
  if (isVideo) {
    try {
      return await captureViaMediaElement(blob, onProgress)
    } catch {
      return viaDecode()
    }
  }

  // 音声ファイルは高速パス（mp3 / m4a / wav など）
  try {
    return await viaDecode()
  } catch {
    return captureViaMediaElement(blob, onProgress)
  }
}

// duration が Infinity/0 のメディア（画面録画など）で、終端シークして長さを確定させる
function resolveDuration(el: HTMLMediaElement): Promise<number> {
  return new Promise((resolve) => {
    let done = false
    const finish = (d: number) => {
      if (done) return
      done = true
      el.removeEventListener('timeupdate', onEv)
      el.removeEventListener('durationchange', onEv)
      try {
        el.currentTime = 0
      } catch {
        /* ignore */
      }
      resolve(isFinite(d) && d > 0 ? d : 0)
    }
    const onEv = () => {
      if (isFinite(el.duration) && el.duration > 0) finish(el.duration)
    }
    el.addEventListener('timeupdate', onEv)
    el.addEventListener('durationchange', onEv)
    el.addEventListener('seeked', onEv)
    try {
      el.muted = true
      el.currentTime = 1e7 // 大きな値へシーク→ brower が実長を計算する
    } catch {
      /* ignore */
    }
    // 取れなくても止めない。短めに打ち切り、以降は取り込み中に取り直す。
    setTimeout(() => finish(el.duration), 1500)
  })
}

// 動画/未対応コンテナを再生しながら音声サンプルを集めて AudioBuffer にする。
// ※ 音程を保つため等倍再生するので、取り込みには曲の長さぶんの時間がかかる。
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

    // 画面録画(.mov)などは duration が Infinity のことがある。そのままだと進捗％が出ない。
    // いったん終端へシークして長さを確定させ、先頭に戻す。
    let duration = isFinite(el.duration) ? el.duration : 0
    if (!(duration > 0)) {
      duration = await resolveDuration(el)
    }
    el.muted = false // resolveDuration で muted にしたのを戻す（取り込み信号が無音にならないように）

    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
    await ctx.resume().catch(() => {})
    const sampleRate = ctx.sampleRate
    const source = ctx.createMediaElementSource(el)
    const proc = ctx.createScriptProcessor(4096, 1, 1)
    // スピーカーには出さない（音量0のゲイン経由で destination に繋ぐとノードが動く）
    const silent = ctx.createGain()
    silent.gain.value = 0

    // 再生開始後に duration が確定することも多いので、取り込み中に取り直す。
    // それでも不明なら経過時間ベースで必ず前進させる（固まって見えないように）。
    let dur = duration
    const chunks: Float32Array[] = []
    proc.onaudioprocess = (e) => {
      chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)))
      if (!(dur > 0) && isFinite(el.duration) && el.duration > 0) dur = el.duration
      if (onProgress) {
        const ct = el.currentTime || 0
        const p = dur > 0 ? Math.min(0.99, ct / dur) : Math.min(0.95, ct / (ct + 30))
        onProgress(p)
      }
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
    const out = ctx.createBuffer(1, total, sampleRate)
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
