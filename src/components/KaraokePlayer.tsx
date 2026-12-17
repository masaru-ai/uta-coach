import { useEffect, useRef, useState } from 'react'
import { PitchShifter } from 'soundtouchjs'
import type { Contour, PitchPoint } from '../audio/analyze'
import { decodeToBuffer } from '../audio/analyze'
import { detectPitch, hzToMidi, midiToNoteName } from '../audio/pitch'

// =============================================================
// カラオケ再生：音源を流しながら音程バーをスクロールさせ、マイクの声を
// リアルタイムに点で重ね、歌い終わりに採点用のユーザー音程カーブを返す。
//
// キー（高さ）＝ソフトのピッチシフト(soundtouchjs)で半音/オクターブ単位の移調（テンポは維持）。
// テンポ＝再生速度（音程は維持）。どちらも歌いながら変更可。
// 移調したぶんは音程バーも採点も同じだけずらす（keyShift を onComplete で返す）。
// =============================================================

interface Bar {
  startT: number
  endT: number
  note: number // MIDIノート（整数, 原曲キー）
}

interface Props {
  name: string
  blob: Blob
  contour: Contour
  onComplete: (userContour: Contour, keyShift: number) => void
  onExit: () => void
}

const PPS = 130
const NOW_RATIO = 0.28
const BUFFER_SIZE = 4096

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
  const ctxRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const shifterRef = useRef<PitchShifter | null>(null)
  const bufferRef = useRef<AudioBuffer | null>(null)
  const rafRef = useRef<number | null>(null)
  const pointsRef = useRef<PitchPoint[]>([])
  const liveMidiRef = useRef<number | null>(null)
  const endedRef = useRef(false)

  // 再生位置(原曲秒)の補間用
  const posEventRef = useRef(0)
  const posWallRef = useRef(0)

  const barsRef = useRef<Bar[]>(buildBars(contour))
  const rangeRef = useRef<{ min: number; max: number }>({ min: 48, max: 72 })

  const [phase, setPhase] = useState<'ready' | 'countdown' | 'singing' | 'error'>('ready')
  const [count, setCount] = useState(3)
  const [errorMsg, setErrorMsg] = useState('')
  const [keyShift, setKeyShift] = useState(0) // 半音
  const [tempo, setTempo] = useState(1) // 0.5〜1.5
  const keyShiftRef = useRef(0)

  useEffect(() => {
    keyShiftRef.current = keyShift
    if (shifterRef.current) shifterRef.current.pitchSemitones = keyShift
    draw(currentPos())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyShift])

  useEffect(() => {
    if (shifterRef.current) shifterRef.current.tempo = tempo
  }, [tempo])

  // 音程レンジ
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
    draw(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function cleanup() {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    try {
      shifterRef.current?.off()
      shifterRef.current?.disconnect()
    } catch {
      /* ignore */
    }
    shifterRef.current = null
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    ctxRef.current?.close().catch(() => {})
    ctxRef.current = null
    analyserRef.current = null
  }

  useEffect(() => () => cleanup(), [])

  function currentPos(): number {
    // 直近イベントからの経過を tempo ぶん進めて補間（原曲秒）
    if (phase !== 'singing' || posWallRef.current === 0) return posEventRef.current
    const dt = (performance.now() - posWallRef.current) / 1000
    return posEventRef.current + dt * tempo
  }

  async function start() {
    setErrorMsg('')
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
      await ctx.resume().catch(() => {})
      ctxRef.current = ctx

      // 音源をこの ctx で復号（サンプルレートを合わせる）
      if (!bufferRef.current) {
        try {
          bufferRef.current = await ctx.decodeAudioData(await blob.arrayBuffer())
        } catch {
          bufferRef.current = await decodeToBuffer(blob)
        }
      }

      // マイク
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const srcNode = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 2048
      srcNode.connect(analyser)
      analyserRef.current = analyser
    } catch {
      setErrorMsg('マイク／音源を準備できませんでした。マイク許可や音源を確認してください。')
      setPhase('error')
      return
    }

    setPhase('countdown')
    for (let c = 3; c >= 1; c--) {
      setCount(c)
      await sleep(700)
    }

    // ピッチシフター作成＆再生開始
    const ctx = ctxRef.current!
    endedRef.current = false
    pointsRef.current = []
    posEventRef.current = 0
    posWallRef.current = performance.now()

    const shifter = new PitchShifter(ctx, bufferRef.current!, BUFFER_SIZE, () => onEnd())
    shifter.tempo = tempo
    shifter.pitchSemitones = keyShiftRef.current
    shifter.on('play', (d) => {
      posEventRef.current = d.timePlayed
      posWallRef.current = performance.now()
    })
    shifter.connect(ctx.destination)
    shifterRef.current = shifter

    setPhase('singing')
    loop()
  }

  function onEnd() {
    if (endedRef.current) return
    finish()
  }

  function loop() {
    const analyser = analyserRef.current
    const ctx = ctxRef.current
    if (!analyser || !ctx) return

    const pos = currentPos()
    const buf = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(buf)

    let sumSq = 0
    for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i]
    const rms = Math.sqrt(sumSq / buf.length)

    let hz: number | null = null
    let clarity = 0
    if (rms > 0.01) {
      const r = detectPitch(buf, ctx.sampleRate)
      hz = r.hz
      clarity = r.clarity
    }
    const midi = hz ? hzToMidi(hz) : null
    liveMidiRef.current = midi
    pointsRef.current.push({ t: pos, hz, midi, clarity, rms })

    draw(pos)
    rafRef.current = requestAnimationFrame(loop)
  }

  function finish() {
    endedRef.current = true
    const dur = contour.duration
    const pts = pointsRef.current
    const userContour: Contour = {
      points: pts.slice(),
      duration: dur || (pts.length ? pts[pts.length - 1].t : 0),
    }
    const ks = keyShiftRef.current
    cleanup()
    onComplete(userContour, ks)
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

    const ks = keyShiftRef.current
    const min = rangeRef.current.min + ks
    const max = rangeRef.current.max + ks
    const nowX = W * NOW_RATIO
    const y = (midi: number) => 10 + (1 - (midi - min) / (max - min)) * (H - 20)
    const x = (t: number) => nowX + (t - nowT) * PPS

    // ドの位置にうっすらガイド線
    for (let m = Math.ceil(min); m <= Math.floor(max); m++) {
      if (((m % 12) + 12) % 12 !== 0) continue
      const yy = y(m)
      ctx2d.strokeStyle = '#1b1d36'
      ctx2d.beginPath()
      ctx2d.moveTo(0, yy)
      ctx2d.lineTo(W, yy)
      ctx2d.stroke()
      ctx2d.fillStyle = '#4a4f78'
      ctx2d.font = '10px sans-serif'
      ctx2d.fillText(midiToNoteName(m), 4, yy - 3)
    }

    for (const b of barsRef.current) {
      const x1 = x(b.startT)
      const x2 = x(b.endT)
      if (x2 < -20 || x1 > W + 20) continue
      const yy = y(b.note + ks)
      const passed = b.endT < nowT
      const active = b.startT <= nowT && nowT <= b.endT
      ctx2d.fillStyle = active ? '#ffd24d' : passed ? '#3a4068' : '#4da3ff'
      roundRect(ctx2d, x1, yy - 5, Math.max(4, x2 - x1), 10, 5)
      ctx2d.fill()
    }

    ctx2d.strokeStyle = '#ff5b9e'
    ctx2d.lineWidth = 2
    ctx2d.beginPath()
    ctx2d.moveTo(nowX, 0)
    ctx2d.lineTo(nowX, H)
    ctx2d.stroke()

    const m = liveMidiRef.current
    if (m != null) {
      const target = nearestBarNote(barsRef.current, nowT)
      const diff = target != null ? Math.abs(((m - (target + ks) + 6) % 12) - 6) : 99
      ctx2d.fillStyle = diff < 0.7 ? '#46d19e' : '#ff8a5b'
      ctx2d.beginPath()
      ctx2d.arc(nowX, y(m), 8, 0, Math.PI * 2)
      ctx2d.fill()
    }
  }

  const showStart = phase === 'ready' || phase === 'error'
  const keyLabel = keyShift === 0 ? '原曲' : (keyShift > 0 ? '+' : '') + keyShift

  return (
    <div className="karaoke">
      <div className="karaoke-head">
        <strong className="karaoke-title">🎤 {name}</strong>
        <button className="karaoke-exit" onClick={() => { cleanup(); onExit() }}>
          ← 曲を選び直す
        </button>
      </div>

      {/* キー・テンポ操作 */}
      <div className="kt-controls">
        <div className="kt-row">
          <span className="kt-label">キー</span>
          <button className="kt-btn" onClick={() => setKeyShift((v) => Math.max(-12, v - 12))} title="1オクターブ下">⤓</button>
          <button className="kt-btn" onClick={() => setKeyShift((v) => Math.max(-12, v - 1))}>−</button>
          <span className="kt-val">{keyLabel}</span>
          <button className="kt-btn" onClick={() => setKeyShift((v) => Math.min(12, v + 1))}>＋</button>
          <button className="kt-btn" onClick={() => setKeyShift((v) => Math.min(12, v + 12))} title="1オクターブ上">⤒</button>
          {keyShift !== 0 && <button className="kt-reset" onClick={() => setKeyShift(0)}>戻す</button>}
        </div>
        <div className="kt-row">
          <span className="kt-label">テンポ</span>
          <input
            type="range"
            min={0.5}
            max={1.5}
            step={0.05}
            value={tempo}
            onChange={(e) => setTempo(Number(e.target.value))}
            className="kt-slider"
          />
          <span className="kt-val">{Math.round(tempo * 100)}%</span>
          {tempo !== 1 && <button className="kt-reset" onClick={() => setTempo(1)}>戻す</button>}
        </div>
      </div>

      <div className="karaoke-stage">
        <canvas ref={canvasRef} className="karaoke-canvas" />
        {phase === 'countdown' && <div className="karaoke-count">{count}</div>}
        {phase === 'ready' && (
          <div className="karaoke-overlay">
            <p>お手本の音源が流れます。<br />ピンクの「今」ラインに来た青いバーの高さで歌ってください。<br />キー・テンポは歌いながらでも変えられます。</p>
          </div>
        )}
        {phase === 'error' && <div className="karaoke-overlay error-text">{errorMsg}</div>}
      </div>

      <div className="karaoke-controls">
        {showStart ? (
          <button className="btn rec-start" onClick={start}>
            ● スタート（カウント後に再生）
          </button>
        ) : (
          <button className="btn rec-stop" onClick={finish} disabled={phase === 'countdown'}>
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
