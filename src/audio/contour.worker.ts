/// <reference lib="webworker" />
import { detectPitch, hzToMidi } from './pitch'
import type { PitchPoint } from './analyze'

// 全曲の音程抽出はメインスレッドだとUIが固まるほど重いので、この Worker で回し進捗を返す。
interface Req {
  pcm: Float32Array
  sampleRate: number
  frameSize: number
  hop: number
  step: number
}

self.onmessage = (e: MessageEvent<Req>) => {
  const { pcm, sampleRate, frameSize, hop, step } = e.data
  const points: PitchPoint[] = []
  const totalFrames = Math.max(1, Math.floor((pcm.length - frameSize) / hop) + 1)
  let done = 0
  let lastReported = 0

  for (let start = 0; start + frameSize <= pcm.length; start += hop) {
    const frame = pcm.subarray(start, start + frameSize)
    const { hz, clarity } = detectPitch(frame as Float32Array, sampleRate, step)
    const t = (start + frameSize / 2) / sampleRate
    points.push({ t, hz, midi: hz ? hzToMidi(hz) : null, clarity })

    done++
    const p = done / totalFrames
    if (p - lastReported >= 0.02) {
      lastReported = p
      ;(self as unknown as Worker).postMessage({ type: 'progress', p })
    }
  }

  ;(self as unknown as Worker).postMessage({ type: 'done', points })
}
