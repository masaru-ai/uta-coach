import type { Contour, PitchPoint } from './audio/analyze'

// =============================================================
// 本家音源の音程カーブから「カラオケで使われる歌唱テクニック」を検出し、
// 曲のどこで使われているか（時刻）を返す。
//   ・ビブラート : 音を小刻みに上下に揺らす
//   ・しゃくり   : 出だしを下から目的の音へすべり上げる
//   ・こぶし     : 音の途中で一瞬グッと上げて戻す装飾
//   ・フォール   : 語尾を下へすべり落とす
//   ・ロングトーン: 同じ音を長く安定して伸ばす
// ※ あくまで音程カーブからの推定。本家の実際の歌唱と完全一致はしない。
// =============================================================

export type TechniqueType = 'vibrato' | 'shakuri' | 'kobushi' | 'fall' | 'longtone'

export interface TechniqueMark {
  type: TechniqueType
  tStart: number
  tEnd: number
  note: number // 代表のMIDIノート（チャート上のy位置に使う）
}

export const TECH_INFO: Record<TechniqueType, { label: string; color: string; desc: string }> = {
  vibrato: { label: 'ビブラート', color: '#4da3ff', desc: '音を小刻みに揺らす' },
  shakuri: { label: 'しゃくり', color: '#46d19e', desc: '下から目的の音へすべり上げる' },
  kobushi: { label: 'こぶし', color: '#ffd24d', desc: '途中で一瞬グッと上げて戻す' },
  fall: { label: 'フォール', color: '#ff8a5b', desc: '語尾を下へすべり落とす' },
  longtone: { label: 'ロングトーン', color: '#b98cff', desc: '同じ音を長く安定して伸ばす' },
}

interface Run {
  pts: PitchPoint[]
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

function toRun(pts: PitchPoint[]): Run {
  return { pts, start: pts[0].t, end: pts[pts.length - 1].t, dur: pts[pts.length - 1].t - pts[0].t }
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
}
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length)
}
function median(xs: number[]): number {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

// 移動平均を引いた「揺れ」成分（半音単位）
function detrend(midis: number[], win = 6): number[] {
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

// 時刻 t に最も近いインデックス（おおよそ）を使うため、run内の秒→index変換
function idxAtTime(run: Run, targetT: number): number {
  let best = 0
  let bestDt = Infinity
  for (let i = 0; i < run.pts.length; i++) {
    const dt = Math.abs(run.pts[i].t - targetT)
    if (dt < bestDt) {
      bestDt = dt
      best = i
    }
  }
  return best
}

export function detectTechniques(contour: Contour): TechniqueMark[] {
  const marks: TechniqueMark[] = []
  const runs = voicedRuns(contour)

  for (const run of runs) {
    const midis = run.pts.map((p) => p.midi as number)
    if (midis.length < 4) continue
    const note = Math.round(median(midis))

    // ロングトーン: 0.8秒以上 かつ 揺れが小さい
    const d = detrend(midis)
    const wobble = stdev(d) * 100 // ¢
    if (run.dur >= 0.8 && wobble < 45) {
      marks.push({ type: 'longtone', tStart: run.start, tEnd: run.end, note })
    }

    // ビブラート: 0.6秒以上 かつ 4〜8Hz・振幅15〜150¢の規則的な揺れ
    if (run.dur >= 0.6) {
      const amp = stdev(d) * 100
      const freq = estimateFreq(d, run.dur)
      if (freq >= 4 && freq <= 8 && amp >= 15 && amp <= 150) {
        marks.push({ type: 'vibrato', tStart: run.start, tEnd: run.end, note })
      }
    }

    // しゃくり: 出だし ~180ms で 60¢以上 上がって、その後は安定
    const headEnd = idxAtTime(run, run.start + 0.18)
    if (headEnd >= 2) {
      const rise = (midis[headEnd] - midis[0]) * 100
      const settle = stdev(midis.slice(Math.floor(midis.length / 2))) * 100
      if (rise >= 60 && settle < 70) {
        marks.push({ type: 'shakuri', tStart: run.start, tEnd: run.pts[headEnd].t, note })
      }
    }

    // フォール: 語尾 ~200ms で 80¢以上 下がって切れる
    const tailStart = idxAtTime(run, run.end - 0.2)
    if (tailStart <= midis.length - 3) {
      const drop = (midis[tailStart] - midis[midis.length - 1]) * 100
      if (drop >= 80) {
        marks.push({ type: 'fall', tStart: run.pts[tailStart].t, tEnd: run.end, note })
      }
    }

    // こぶし: 途中で 80¢以上 上がってすぐ戻る瞬間的な山
    for (let i = 2; i < midis.length - 2; i++) {
      const bump = (midis[i] - (midis[i - 2] + midis[i + 2]) / 2) * 100
      if (bump >= 80) {
        marks.push({ type: 'kobushi', tStart: run.pts[i].t, tEnd: run.pts[i].t, note: Math.round(midis[i]) })
        i += 4 // 同じ山を二重カウントしない
      }
    }
  }

  return marks.sort((a, b) => a.tStart - b.tStart)
}
