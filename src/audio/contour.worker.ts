/// <reference lib="webworker" />
import { detectPitch, hzToMidi } from './pitch'
import type { PitchPoint } from './analyze'

// 全曲の音程抽出はメインスレッドだとUIが固まるほど重いので、
// この Worker で回して進捗を返す。PCM(Float32Array) は transfer で受け取る。

interface Req {
  pcm: Float32Array
  sampleRate: number
  duration: number
  frameSize: number
  hop: number
  step: number
}

self.onmessage = (e: MessageEvent<Req>) => {
  const { pcm, sampleRate, duration, frameSize, hop, step } = e.data
  const points: PitchPoint[] = []
  const totalFrames = Math.max(1, Math.floor((pcm.length - frameSize) / hop) + 1)
  let done = 0
  let lastReported = 0

  for (let start = 0; start + frameSize <= pcm.length; start += hop) {
    const frame = pcm.subarray(start, start + frameSize)
    const { hz, clarity } = detectPitch(frame as Float32Array, sampleRate, step)
    const t = (start + frameSize / 2) / sampleRate
    let sumSq = 0
    for (let i = 0; i < frame.length; i += step) sumSq += frame[i] * frame[i]
    const rms = Math.sqrt(sumSq / (frame.length / step))
    points.push({ t, hz, midi: hz ? hzToMidi(hz) : null, clarity, rms })

    done++
    const p = done / totalFrames
    if (p - lastReported >= 0.03) {
      lastReported = p
      ;(self as unknown as Worker).postMessage({ type: 'progress', p })
    }
  }

  ;(self as unknown as Worker).postMessage({ type: 'done', points, duration })
}
