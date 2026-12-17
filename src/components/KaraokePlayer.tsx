import { useEffect, useRef, useState } from 'react'
import type { Contour, PitchPoint } from '../audio/analyze'
import { detectPitch, hzToMidi } from '../audio/pitch'

// =============================================================
// カラオケ再生：音源を流しながら音程バーをスクロールさせ、
// マイクの声をリアルタイムに点で重ね、歌い終わりに採点用の
// ユーザー音程カーブ(Contour)を返す。
// =============================================================

interface Bar {
  startT: number
  endT: number
  note: number // MIDIノート（整数）
}

interface Props {
  name: string
  blob: Blob // 再生する音源
  contour: Contour // お手本（音程バー・採点の元）
  onComplete: (userContour: Contour) => void
  onExit: () => void
}

const PPS = 130 // 1秒あたりの横ピクセル（スクロール速度）
const NOW_RATIO = 0.28 // 「今」ラインの横位置（左から28%）

// お手本カーブを、半音ごとのフラットな音程バーに分割する
function buildBars(contour: Contour): Bar[] {
  const bars: Bar[] = []
  let cur: Bar | null = null
  for (const p of contour.points) {
    if (p.midi == null) {
      if (cur) {
        bars.push(cur)
        cur = null
      }
      continue
    }
    const note = Math.round(p.midi)
    if (cur && note === cur.note && p.t - cur.endT < 0.18) {
      cur.endT = p.t
    } else {
      if (cur) bars.push(cur)
      cur = { startT: p.t, endT: p.t, note }
    }
  }
  if (cur) bars.push(cur)
  return bars.filter((b) => b.endT - b.startT >= 0.08)
}

export function KaraokePlayer({ name, blob, contour, onComplete, onExit }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const ctxRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const rafRef = useRef<number | null>(null)
  const pointsRef = useRef<PitchPoint[]>([])
  const liveMidiRef = useRef<number | null>(null)

  const barsRef = useRef<Bar[]>(buildBars(contour))
  const rangeRef = useRef<{ min: number; max: number }>({ min: 48, max: 72 })

  const [phase, setPhase] = useState<'ready' | 'countdown' | 'singing' | 'error'>('ready')
  const [count, setCount] = useState(3)
  const [errorMsg, setErrorMsg] = useState('')

  // 音程レンジを決めておく
  useEffect(() => {
    let lo = Infinity
    let hi = -Infinity
    for (const p of contour.points) {
      if (p.midi != null) {
        lo = Math.min(lo, p.midi)
        hi = Math.max(hi, p.midi)
      }
    }
    if (!isFinite(lo)) {
      lo = 48
      hi = 72
    }
    rangeRef.current = { min: Math.floor(lo) - 3, max: Math.ceil(hi) + 3 }
    draw(0) // 初期描画
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const audioUrl = useRef<string>('')
  useEffect(() => {
    audioUrl.current = URL.createObjectURL(blob)
    return () => {
      if (audioUrl.current) URL.revokeObjectURL(audioUrl.current)
    }
  }, [blob])

  function cleanup() {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    ctxRef.current?.close().catch(() => {})
    ctxRef.current = null
    analyserRef.current = null
  }

  useEffect(() => () => cleanup(), [])

  async function start() {
    setErrorMsg('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
      await ctx.resume().catch(() => {})
      const src = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 2048
      src.connect(analyser)
      ctxRef.current = ctx
      analyserRef.current = analyser
    } catch {
      setErrorMsg('マイクを使えませんでした。ブラウザのマイク許可を確認してください。')
      setPhase('error')
      return
    }

    // カウントダウン 3→2→1
    setPhase('countdown')
    setCount(3)
    for (let c = 3; c >= 1; c--) {
      setCount(c)
      await sleep(700)
    }

    // 再生＋録音開始
    pointsRef.current = []
    const audio = audioRef.current!
    audio.currentTime = 0
    setPhase('singing')
    try {
      await audio.play()
    } catch {
      setErrorMsg('音源を再生できませんでした。')
      setPhase('error')
      return
    }
    loop()
  }

  function loop() {
    const audio = audioRef.current
    const analyser = analyserRef.current
    const ctx = ctxRef.current
    if (!audio || !analyser || !ctx) return

    const t = audio.currentTime
    const buf = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(buf)

    // 音量(RMS)
    let sumSq = 0
    for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i]
    const rms = Math.sqrt(sumSq / buf.length)

    // 音程検出（小さすぎる音は無視）
    let hz: number | null = null
    let clarity = 0
    if (rms > 0.01) {
      const r = detectPitch(buf, ctx.sampleRate)
      hz = r.hz
      clarity = r.clarity
    }
    const midi = hz ? hzToMidi(hz) : null
    liveMidiRef.current = midi
    pointsRef.current.push({ t, hz, midi, clarity, rms })

    draw(t)

    if (audio.ended || audio.paused) {
      finish()
      return
    }
    rafRef.current = requestAnimationFrame(loop)
  }

  function finish() {
    const audio = audioRef.current
    const duration = audio?.duration && isFinite(audio.duration) ? audio.duration : 0
    const pts = pointsRef.current
    const userContour: Contour = {
      points: pts.slice(),
      duration: duration || (pts.length ? pts[pts.length - 1].t : 0),
    }
    cleanup()
    onComplete(userContour)
  }

  function stopEarly() {
    const audio = audioRef.current
    audio?.pause()
    finish()
  }

  function draw(nowT: number) {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx2d = canvas.getContext('2d')!
    const dpr = window.devicePixelRatio || 1
    const W = canvas.clientWidth
    const H = canvas.clientHeight
    canvas.width = W * dpr
    canvas.height = H * dpr
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0)

    ctx2d.fillStyle = '#0d0e1f'
    ctx2d.fillRect(0, 0, W, H)

    const { min, max } = rangeRef.current
    const nowX = W * NOW_RATIO
    const y = (midi: number) => 10 + (1 - (midi - min) / (max - min)) * (H - 20)
    const x = (t: number) => nowX + (t - nowT) * PPS

    // 音程バー
    for (const b of barsRef.current) {
      const x1 = x(b.startT)
      const x2 = x(b.endT)
      if (x2 < -20 || x1 > W + 20) continue
      const yy = y(b.note)
      const passed = b.endT < nowT
      const active = b.startT <= nowT && nowT <= b.endT
      ctx2d.fillStyle = active ? '#ffd24d' : passed ? '#3a4068' : '#4da3ff'
      roundRect(ctx2d, x1, yy - 5, Math.max(4, x2 - x1), 10, 5)
      ctx2d.fill()
    }

    // 「今」ライン
    ctx2d.strokeStyle = '#ff5b9e'
    ctx2d.lineWidth = 2
    ctx2d.beginPath()
    ctx2d.moveTo(nowX, 0)
    ctx2d.lineTo(nowX, H)
    ctx2d.stroke()

    // 自分の声（点）
    const m = liveMidiRef.current
    if (m != null) {
      // 近いお手本バーとの差で色分け
      const target = nearestBarNote(barsRef.current, nowT)
      let diff = target != null ? Math.abs(((m - target + 6) % 12) - 6) : 99
      const close = diff < 0.7
      ctx2d.fillStyle = close ? '#46d19e' : '#ff8a5b'
      ctx2d.beginPath()
      ctx2d.arc(nowX, y(m), 8, 0, Math.PI * 2)
      ctx2d.fill()
    }
  }

  const showStart = phase === 'ready' || phase === 'error'

  return (
    <div className="karaoke">
      <div className="karaoke-head">
        <strong className="karaoke-title">🎤 {name}</strong>
        <button className="karaoke-exit" onClick={() => { cleanup(); onExit() }}>
          ← 曲を選び直す
        </button>
      </div>

      <div className="karaoke-stage">
        <canvas ref={canvasRef} className="karaoke-canvas" />
        {phase === 'countdown' && <div className="karaoke-count">{count}</div>}
        {phase === 'ready' && (
          <div className="karaoke-overlay">
            <p>お手本の音源が流れます。<br />ピンクの「今」ラインに来た青いバーの高さで歌ってください。</p>
          </div>
        )}
        {phase === 'error' && <div className="karaoke-overlay error-text">{errorMsg}</div>}
      </div>

      <audio ref={audioRef} src={audioUrl.current} preload="auto" />

      <div className="karaoke-controls">
        {showStart ? (
          <button className="btn rec-start" onClick={start}>
            ● スタート（カウント後に再生）
          </button>
        ) : (
          <button className="btn rec-stop" onClick={stopEarly} disabled={phase === 'countdown'}>
            ⏹ 途中でやめて採点
          </button>
        )}
      </div>
      <p className="hint karaoke-legend">
        <span className="lg-bar upcoming" /> これから &nbsp;
        <span className="lg-bar active" /> 今 &nbsp;
        <span className="lg-dot close" /> 合ってる &nbsp;
        <span className="lg-dot off" /> ズレ
      </p>
    </div>
  )
}

function nearestBarNote(bars: Bar[], t: number): number | null {
  let best: number | null = null
  let bestDt = Infinity
  for (const b of bars) {
    const dt = t < b.startT ? b.startT - t : t > b.endT ? t - b.endT : 0
    if (dt < bestDt) {
      bestDt = dt
      best = b.note
    }
  }
  return bestDt <= 0.25 ? best : null
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, h / 2, w / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
