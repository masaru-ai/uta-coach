import { useEffect, useMemo, useRef, useState } from 'react'
import { Recorder } from './audio/recorder'
import { decodeToBuffer, toContour, compareContours } from './audio/analyze'
import type { Contour, Comparison } from './audio/analyze'
import { makeAdvice } from './advice'
import type { Advice } from './advice'
import { PitchChart } from './components/PitchChart'
import { detectTechniques, TECH_INFO } from './techniques'
import type { TechniqueType } from './techniques'
import { addSong, listSongs, getSong, deleteSong } from './library'
import type { SongMeta } from './library'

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
  const [refAudioUrl, setRefAudioUrl] = useState<string>('')
  const [userContour, setUserContour] = useState<Contour | null>(null)
  const [userAudioUrl, setUserAudioUrl] = useState<string>('')
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [advice, setAdvice] = useState<Advice | null>(null)
  const [error, setError] = useState<string>('')
  const [refProgress, setRefProgress] = useState<number | null>(null)
  const [analyzeProgress, setAnalyzeProgress] = useState<number | null>(null)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [refTime, setRefTime] = useState<number>(0)
  const [songs, setSongs] = useState<SongMeta[]>([])
  const [currentId, setCurrentId] = useState<string>('')
  const [query, setQuery] = useState('')
  const [refBusy, setRefBusy] = useState(false) // 本家の読み込み・解析中

  const recorderRef = useRef<Recorder | null>(null)
  const refAudioRef = useRef<HTMLAudioElement | null>(null)

  // 本家のテクニック検出（本家コントゥアが変わったら再計算）
  const marks = useMemo(() => (refContour ? detectTechniques(refContour) : []), [refContour])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY)
      if (raw) setHistory(JSON.parse(raw))
    } catch {
      /* ignore */
    }
    refreshSongs()
  }, [])

  async function refreshSongs() {
    try {
      setSongs(await listSongs())
    } catch {
      /* ignore */
    }
  }

  function saveHistory(items: HistoryItem[]) {
    setHistory(items)
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 50)))
  }

  function loadRefFromBlob(name: string, blob: Blob, contour: Contour, id: string) {
    setRefContour(contour)
    setRefName(name)
    setCurrentId(id)
    if (refAudioUrl) URL.revokeObjectURL(refAudioUrl)
    setRefAudioUrl(URL.createObjectURL(blob))
    setRefTime(0)
    // 別の曲に切り替えたら前の歌唱結果はリセット
    setUserContour(null)
    setComparison(null)
    setAdvice(null)
  }

  // 保存済みの曲を選ぶ
  async function selectSong(id: string) {
    setError('')
    try {
      const s = await getSong(id)
      if (!s) {
        setError('曲が見つかりませんでした。')
        return
      }
      loadRefFromBlob(s.name, s.blob, s.contour, s.id)
    } catch (err) {
      setError('曲の読み込みに失敗しました: ' + (err as Error).message)
    }
  }

  async function removeSong(id: string) {
    await deleteSong(id)
    if (currentId === id) {
      setRefContour(null)
      setRefName('')
      setCurrentId('')
      if (refAudioUrl) URL.revokeObjectURL(refAudioUrl)
      setRefAudioUrl('')
    }
    refreshSongs()
  }

  async function onPickReference(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setError('')
    setRefBusy(true)
    setRefProgress(null)
    setAnalyzeProgress(null)
    try {
      const buf = await decodeToBuffer(file, (p) => setRefProgress(p))
      setRefProgress(null)
      setAnalyzeProgress(0)
      const contour = await toContour(buf, (p) => setAnalyzeProgress(p))
      // ライブラリに保存（端末内にずっと保存）
      const meta = await addSong(file.name, file, contour, buf.duration)
      await refreshSongs()
      loadRefFromBlob(file.name, file, contour, meta.id)
    } catch (err) {
      setError(
        'この音源は読み込めませんでした。別の形式（mp3 / m4a / wav）や別の動画で試してみてください。詳細: ' +
          (err as Error).message
      )
    } finally {
      setRefBusy(false)
      setRefProgress(null)
      setAnalyzeProgress(null)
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
    } catch {
      setError('マイクを使えませんでした。ブラウザのマイク許可を確認してください。')
      setStatus('idle')
    }
  }

  async function stopRecording() {
    const rec = recorderRef.current
    if (!rec) return
    setStatus('analyzing')
    setAnalyzeProgress(0)
    try {
      const blob = await rec.stop()
      recorderRef.current = null
      if (userAudioUrl) URL.revokeObjectURL(userAudioUrl)
      setUserAudioUrl(URL.createObjectURL(blob))

      const buf = await decodeToBuffer(blob)
      const contour = await toContour(buf, (p) => setAnalyzeProgress(p))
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
      setAnalyzeProgress(null)
    }
  }

  function seekRef(t: number) {
    const el = refAudioRef.current
    if (!el) return
    el.currentTime = Math.max(0, t - 0.15) // 少し手前から
    el.play().catch(() => {})
  }

  // 検索で曲を絞り込み（曲名の部分一致、大文字小文字を無視）
  const q = query.trim().toLowerCase()
  const filteredSongs = q ? songs.filter((s) => s.name.toLowerCase().includes(q)) : songs

  // テクニックを種類ごとにまとめる
  const grouped = useMemo(() => {
    const g: Record<TechniqueType, typeof marks> = {
      vibrato: [],
      shakuri: [],
      kobushi: [],
      fall: [],
      longtone: [],
    }
    for (const m of marks) g[m.type].push(m)
    return g
  }, [marks])

  return (
    <div className="app">
      <header className="hero">
        <h1>🎤 歌コーチ</h1>
        <p className="tagline">本家のテクニックを見える化。録音して、ズレと上達ポイントを。</p>
      </header>

      <section className="card">
        <h2>1. 本家音源をえらぶ</h2>
        <p className="hint">
          お手本の音源を追加すると、この端末内にずっと保存され、下の一覧からいつでも選べます（外部には送信しません）。
          mp3 / m4a / wav のほか、写真フォルダの動画（mov / mp4）もOK。
        </p>
        <label className="file-btn">
          ＋ 曲を追加
          {/* iOS Safari で「ファイル」アプリ内の曲が選べるよう accept は付けない（絞ると選択肢が消えることがある） */}
          <input type="file" onChange={onPickReference} hidden />
        </label>
        <p className="hint">
          ⚠️ Apple Music / Spotify アプリ内の曲は保護されていて選べません。「ファイル」アプリ内の音源（mp3 / m4a / wav）や「写真」の動画を選んでください。
        </p>
        {currentId && refName && !refBusy && <span className="ref-name">✓ {refName}</span>}

        {refBusy && refProgress != null && (
          <div className="ref-progress">
            📥 音源を読み込み中… {Math.round(refProgress * 100)}%
            <div className="pbar"><div className="pbar-fill" style={{ width: `${Math.round(refProgress * 100)}%` }} /></div>
          </div>
        )}
        {refBusy && analyzeProgress != null && refProgress == null && (
          <div className="ref-progress">
            🎵 曲を分析中… {Math.round(analyzeProgress * 100)}%
            <div className="pbar"><div className="pbar-fill" style={{ width: `${Math.round(analyzeProgress * 100)}%` }} /></div>
          </div>
        )}
        {refBusy && refProgress == null && analyzeProgress == null && (
          <div className="ref-progress">⏳ 取り込みを準備中…（動画は長さを確認しています）</div>
        )}

        {songs.length > 0 && (
          <>
            <div className="search-row">
              <input
                type="search"
                className="search-input"
                placeholder="🔍 保存した曲を検索"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button className="search-clear" onClick={() => setQuery('')} title="クリア">×</button>
              )}
            </div>
            {filteredSongs.length > 0 ? (
              <ul className="song-list">
                {filteredSongs.map((s) => (
                  <li key={s.id} className={'song' + (currentId === s.id ? ' active' : '')}>
                    <button className="song-pick" onClick={() => selectSong(s.id)}>
                      <span className="song-name">🎵 {s.name}</span>
                      <span className="song-dur">{fmtTime(s.duration)}</span>
                    </button>
                    <button className="song-del" title="削除" onClick={() => removeSong(s.id)}>×</button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="hint">「{query}」に一致する曲はありません。</p>
            )}
          </>
        )}
      </section>

      {error && <div className="error">{error}</div>}

      {/* 本家のテクニック */}
      {refContour && (
        <section className="card">
          <h2>この曲で使われているテクニック（本家）</h2>
          <p className="hint">本家の音程カーブから検出した、カラオケでよく使う歌い回しです。時刻を押すとそこから本家を再生します（下のグラフにも位置を表示）。</p>

          {refAudioUrl && (
            <audio
              ref={refAudioRef}
              className="player"
              controls
              src={refAudioUrl}
              onTimeUpdate={(e) => setRefTime((e.target as HTMLAudioElement).currentTime)}
            />
          )}

          <div className="tech-legend">
            {(Object.keys(TECH_INFO) as TechniqueType[]).map((t) => (
              <span className="tech-chip" key={t}>
                <span className="tech-swatch" style={{ background: TECH_INFO[t].color }} />
                {TECH_INFO[t].label}
                <b className="tech-count">{grouped[t].length}</b>
              </span>
            ))}
          </div>

          {marks.length === 0 ? (
            <p className="hint">はっきりしたテクニックは検出されませんでした（素直なメロディかもしれません）。</p>
          ) : (
            <div className="tech-groups">
              {(Object.keys(TECH_INFO) as TechniqueType[])
                .filter((t) => grouped[t].length > 0)
                .map((t) => (
                  <div className="tech-group" key={t}>
                    <div className="tech-group-head">
                      <span className="tech-swatch" style={{ background: TECH_INFO[t].color }} />
                      <strong>{TECH_INFO[t].label}</strong>
                      <span className="hint"> — {TECH_INFO[t].desc}</span>
                    </div>
                    <div className="tech-times">
                      {grouped[t].map((m, i) => (
                        <button className="tech-time" key={i} onClick={() => seekRef(m.tStart)}>
                          ▶ {fmtTime(m.tStart)}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
            </div>
          )}
        </section>
      )}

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
          {status === 'analyzing' && refContour != null && (
            <span className="analyzing">
              解析中… {analyzeProgress != null ? `${Math.round(analyzeProgress * 100)}%` : ''}
            </span>
          )}
        </div>
        {userAudioUrl && <audio className="player" controls src={userAudioUrl} />}
      </section>

      <section className="card">
        <h2>3. ズレの可視化</h2>
        <PitchChart user={userContour} ref={refContour} marks={marks} playheadT={refTime} />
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

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}
