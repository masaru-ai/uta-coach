import { useEffect, useRef } from 'react'
import type { Contour } from '../audio/analyze'
import { midiToNoteName } from '../audio/pitch'

interface Props {
  user: Contour | null
  ref: Contour | null
}

// 本家(青)と自分(ピンク)の音程カーブを時間軸に重ねて描く。
// 縦軸=音の高さ(MIDIノート), 横軸=時間(秒)。
export function PitchChart({ user, ref: refContour }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')!
    const dpr = window.devicePixelRatio || 1
    const W = canvas.clientWidth
    const H = canvas.clientHeight
    canvas.width = W * dpr
    canvas.height = H * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)

    // 背景
    ctx.fillStyle = '#0f1021'
    ctx.fillRect(0, 0, W, H)

    const contours = [refContour, user].filter(Boolean) as Contour[]
    if (contours.length === 0) {
      ctx.fillStyle = '#555'
      ctx.font = '14px sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText('録音すると、ここに音程のカーブが表示されます', W / 2, H / 2)
      return
    }

    // 範囲を決める
    let minMidi = Infinity
    let maxMidi = -Infinity
    let maxT = 0
    for (const c of contours) {
      maxT = Math.max(maxT, c.duration)
      for (const p of c.points) {
        if (p.midi != null) {
          minMidi = Math.min(minMidi, p.midi)
          maxMidi = Math.max(maxMidi, p.midi)
        }
      }
    }
    if (!isFinite(minMidi)) {
      minMidi = 48
      maxMidi = 72
    }
    minMidi = Math.floor(minMidi) - 2
    maxMidi = Math.ceil(maxMidi) + 2
    if (maxT <= 0) maxT = 1

    const padL = 44
    const padB = 22
    const plotW = W - padL - 8
    const plotH = H - padB - 8

    const x = (t: number) => padL + (t / maxT) * plotW
    const y = (midi: number) => 8 + (1 - (midi - minMidi) / (maxMidi - minMidi)) * plotH

    // 横の音程ガイド線（1オクターブ=12半音おきに主線、半音ごとに薄線）
    for (let m = minMidi; m <= maxMidi; m++) {
      const yy = y(m)
      const isC = ((m % 12) + 12) % 12 === 0
      ctx.strokeStyle = isC ? '#2a2c4a' : '#1a1b30'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(padL, yy)
      ctx.lineTo(W - 8, yy)
      ctx.stroke()
      if (isC) {
        ctx.fillStyle = '#6a6f9a'
        ctx.font = '10px sans-serif'
        ctx.textAlign = 'right'
        ctx.fillText(midiToNoteName(m), padL - 6, yy + 3)
      }
    }

    // カーブ描画
    const draw = (c: Contour, color: string, width: number) => {
      ctx.strokeStyle = color
      ctx.lineWidth = width
      ctx.lineJoin = 'round'
      let drawing = false
      ctx.beginPath()
      for (const p of c.points) {
        if (p.midi == null) {
          drawing = false
          continue
        }
        const px = x(p.t)
        const py = y(p.midi)
        if (!drawing) {
          ctx.moveTo(px, py)
          drawing = true
        } else {
          ctx.lineTo(px, py)
        }
      }
      ctx.stroke()
    }

    if (refContour) draw(refContour, '#4da3ff', 2.5)
    if (user) draw(user, '#ff5b9e', 2)

    // 時間軸ラベル
    ctx.fillStyle = '#6a6f9a'
    ctx.font = '10px sans-serif'
    ctx.textAlign = 'center'
    for (let s = 0; s <= maxT; s += Math.max(1, Math.ceil(maxT / 8))) {
      ctx.fillText(`${s}s`, x(s), H - 6)
    }
  }, [user, refContour])

  return (
    <div className="chart-wrap">
      <canvas ref={canvasRef} className="pitch-canvas" />
      <div className="legend">
        <span className="dot ref" /> 本家音源
        <span className="dot user" /> あなた
      </div>
    </div>
  )
}
