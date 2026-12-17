import { useEffect, useRef, useState } from 'react'
import { Recorder } from './audio/recorder'
import { decodeToBuffer, extractContour, compareContours } from './audio/analyze'
import type { Contour, Comparison } from './audio/analyze'
import { makeAdvice } from './advice'
import type { Advice } from './advice'
import { PitchChart } from './components/PitchChart'

interface HistoryItem {
  id: string
  date: string
  meanAbsCents: number
  inTuneRatio: number
  summary: string
}

const HISTORY_KEY = 'uta-coach-history'

export function App() {
  const [status, setStatus] = useState<'idle' | 'recording' | 'analyzing'>('idle')
  const [refContour, setRefContour] = useState<Contour | null>(null)
  const [refName, setRefName] = useState<string>('')
  const [userContour, setUserContour] = useState<Contour | null>(null)
  const [userAudioUrl, setUserAudioUrl] = useState<string>('')
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [advice, setAdvice] = useState<Advice | null>(null)
  const [error, setError] = useState<string>('')
  const [refProgress, setRefProgress] = useState<number | null>(null)
  const [history, setHistory] = useState<HistoryItem[]>([])

  const recorderRef = useRef<Recorder | null>(null)

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY)
      if (raw) setHistory(JSON.parse(raw))
    } catch {
      /* ignore */
    }
  }, [])

  function saveHistory(items: HistoryItem[]) {
    setHistory(items)
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 50)))
  }

  async function onPickReference(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setError('')
    setStatus('analyzing')
    setRefProgress(null)
    try {
      const buf = await decodeToBuffer(file, (p) => setRefProgress(p))
      setRefContour(extractContour(buf))
      setRefName(file.name)
    } catch (err) {
      setError(
        'この音源は読み込めませんでした。別の形式（mp3 / m4a / wav）や別の動画で試してみてください。詳細: ' +
          (err as Error).message
      )
    } finally {
      setStatus('idle')
      setRefProgress(null)
      // 同じファイルを選び直せるように入力をリセット
      e.target.value = ''
    }
  }

  async function startRecording() {
    setError('')
    try {
      const rec = new Recorder()
      await rec.start()
      recorderRef.current = rec
      setStatus('recording')
    } catch (err) {
      setError('マイクを使えませんでした。ブラウザのマイク許可を確認してください。')
      setStatus('idle')
    }
  }

  async function stopRecording() {
    const rec = recorderRef.current
    if (!rec) return
    setStatus('analyzing')
    try {
      const blob = await rec.stop()
      recorderRef.current = null
      if (userAudioUrl) URL.revokeObjectURL(userAudioUrl)
      setUserAudioUrl(URL.createObjectURL(blob))

      const buf = await decodeToBuffer(blob)
      const contour = extractContour(buf)
      setUserContour(contour)

      if (refContour) {
        const cmp = compareContours(contour, refContour)
        setComparison(cmp)
        const adv = makeAdvice(cmp)
        setAdvice(adv)
        const item: HistoryItem = {
          id: String(buf.length) + ':' + contour.duration.toFixed(2),
          date: new Date().toLocaleString('ja-JP'),
          meanAbsCents: cmp.meanAbsCents,
          inTuneRatio: cmp.inTuneRatio,
          summary: adv.summary,
        }
        saveHistory([item, ...history])
      } else {
        setComparison(null)
        setAdvice(null)
      }
    } catch (err) {
      setError('解析に失敗しました: ' + (err as Error).message)
    } finally {
      setStatus('idle')
    }
  }

  return (
    <div className="app">
      <header className="hero">
        <h1>🎤 歌コーチ</h1>
        <p className="tagline">録音して、本家とのズレを見える化。あなた専用の練習メニューを。</p>
      </header>

      <section className="card">
        <h2>1. 本家音源をえらぶ</h2>
        <p className="hint">お手本にしたい音源を選びます。音楽ファイル（mp3 / m4a / wav）のほか、写真フォルダの動画（mov / mp4）もOKです。</p>
        <label className="file-btn">
          ファイル／写真フォルダから選ぶ
          <input type="file" accept="audio/*,video/*" onChange={onPickReference} hidden />
        </label>
        {refName && refProgress == null && <span className="ref-name">✓ {refName}</span>}
        {refProgress != null && (
          <div className="ref-progress">
            🎬 動画から音声を取り込み中… {Math.round(refProgress * 100)}%
            <span className="hint"> （音程を保つため等倍で再生します。曲の長さぶんお待ちください）</span>
          </div>
        )}
      </section>

      <section className="card">
        <h2>2. 歌を録音する</h2>
        <p className="hint">同じ箇所を歌ってください。マイクの許可を求められたら「許可」を選んでください。</p>
        <div className="rec-controls">
          {status === 'recording' ? (
            <button className="btn rec-stop" onClick={stopRecording}>
              ⏹ 停止して解析
            </button>
          ) : (
            <button className="btn rec-start" onClick={startRecording} disabled={status === 'analyzing'}>
              ● 録音スタート
            </button>
          )}
          {status === 'recording' && <span className="rec-dot">録音中…</span>}
          {status === 'analyzing' && <span className="analyzing">解析中…</span>}
        </div>
        {userAudioUrl && (
          <audio className="player" controls src={userAudioUrl} />
        )}
      </section>

      {error && <div className="error">{error}</div>}

      <section className="card">
        <h2>3. ズレの可視化</h2>
        <PitchChart user={userContour} ref={refContour} />
      </section>

      {comparison && advice && (
        <section className="card result">
          <h2>4. 傾向とアドバイス</h2>
          <p className="summary">{advice.summary}</p>

          <div className="metrics">
            <Metric label="平均ズレ" value={`${Math.round(comparison.meanAbsCents)} ¢`} />
            <Metric label="合致率" value={`${Math.round(comparison.inTuneRatio * 100)} %`} />
            <Metric
              label="高さの偏り"
              value={
                comparison.meanSignedCents > 15
                  ? '高め↑'
                  : comparison.meanSignedCents < -15
                  ? '低め↓'
                  : 'ちょうど'
              }
            />
          </div>

          <h3>あなたの傾向</h3>
          <ul>
            {advice.tendencies.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>

          <h3>おすすめ練習メニュー</h3>
          <ul className="drills">
            {advice.drills.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        </section>
      )}

      {history.length > 0 && (
        <section className="card">
          <h2>これまでの記録</h2>
          <ul className="history">
            {history.map((h) => (
              <li key={h.id + h.date}>
                <span className="h-date">{h.date}</span>
                <span className="h-score">
                  ズレ {Math.round(h.meanAbsCents)}¢ / 合致 {Math.round(h.inTuneRatio * 100)}%
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="foot">
        歌コーチ — ブラウザ内で解析（音源はどこにも送信されません）
      </footer>
    </div>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="metric">
      <div className="metric-value">{value}</div>
      <div className="metric-label">{label}</div>
    </div>
  )
}
