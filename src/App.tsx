import { useEffect, useRef, useState } from 'react'
import { Recorder } from './audio/recorder'
import { decodeToBuffer, toContour, compareContours } from './audio/analyze'
import type { Contour, Comparison } from './audio/analyze'
import { makeAdvice } from './advice'
import { PitchChart } from './components/PitchChart'
import { KaraokePlayer } from './components/KaraokePlayer'
import { scoreSong, MODE_LABELS } from './score'
import type { ScoringMode, ScoreResult } from './score'
import { generateAiAdvice, getApiKey, setApiKey, hasApiKey } from './ai'
import type { AiAdvice } from './ai'
import { addSong, listSongs, getSong, deleteSong } from './library'
import type { SongMeta } from './library'

interface HistoryItem {
  id: string
  date: string
  song: string
  meanAbsCents: number
  inTuneRatio: number
  score?: number
  mode?: ScoringMode
}

interface CurrentSong {
  id: string
  name: string
  blob: Blob
  contour: Contour
}

const HISTORY_KEY = 'uta-coach-history'
const MODE_KEY = 'uta-coach-mode'

export function App() {
  const [mode, setMode] = useState<ScoringMode>('joysound')
  const [songs, setSongs] = useState<SongMeta[]>([])
  const [current, setCurrent] = useState<CurrentSong | null>(null)
  const [busy, setBusy] = useState<string>('') // 空=idle, それ以外は作業中の表示文
  const [refProgress, setRefProgress] = useState<number | null>(null)
  const [analyzeProgress, setAnalyzeProgress] = useState<number | null>(null)
  const [error, setError] = useState<string>('')

  const [userContour, setUserContour] = useState<Contour | null>(null)
  const [scoredRef, setScoredRef] = useState<Contour | null>(null) // 採点に使ったお手本（キー変更ぶん移調済み）
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [score, setScore] = useState<ScoreResult | null>(null)
  const [ruleAdvice, setRuleAdvice] = useState<ReturnType<typeof makeAdvice> | null>(null)
  const [aiAdvice, setAiAdvice] = useState<AiAdvice | null>(null)
  const [aiState, setAiState] = useState<'off' | 'loading' | 'done' | 'error'>('off')
  const [aiError, setAiError] = useState<string>('')

  const [history, setHistory] = useState<HistoryItem[]>([])
  const [query, setQuery] = useState('')
  const [showSettings, setShowSettings] = useState(!hasApiKey())
  const [keyInput, setKeyInput] = useState('')
  const [keySaved, setKeySaved] = useState(hasApiKey())

  // 録音（音源なしで歌う）用
  const [recStatus, setRecStatus] = useState<'idle' | 'recording' | 'analyzing'>('idle')
  const [userAudioUrl, setUserAudioUrl] = useState<string>('')
  const recorderRef = useRef<Recorder | null>(null)

  const resultRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY)
      if (raw) setHistory(JSON.parse(raw))
      const savedMode = localStorage.getItem(MODE_KEY)
      if (savedMode === 'joysound' || savedMode === 'dam') setMode(savedMode)
    } catch {
      /* ignore */
    }
    refreshSongs()
  }, [])

  // モード切替で採点だけやり直す（録り直し不要）
  useEffect(() => {
    const ref = scoredRef ?? current?.contour
    if (userContour && ref && comparison) {
      setScore(scoreSong(userContour, ref, comparison, mode))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  async function refreshSongs() {
    try {
      setSongs(await listSongs())
    } catch {
      /* ignore */
    }
  }

  function changeMode(m: ScoringMode) {
    setMode(m)
    try {
      localStorage.setItem(MODE_KEY, m)
    } catch {
      /* ignore */
    }
  }

  function saveHistory(items: HistoryItem[]) {
    setHistory(items)
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 50)))
    } catch {
      /* ignore */
    }
  }

  function resetResults() {
    setUserContour(null)
    setScoredRef(null)
    setComparison(null)
    setScore(null)
    setRuleAdvice(null)
    setAiAdvice(null)
    setAiState('off')
    setAiError('')
  }

  // ファイル選択（複数可）→ 1曲ずつ 解析 → ライブラリ保存。最初の1曲を選択。
  async function onPickReference(e: React.ChangeEvent<HTMLInputElement>) {
    const inputEl = e.target
    const files = Array.from(inputEl.files ?? [])
    inputEl.value = '' // 同じファイルを選び直せるよう、awaitより前に即リセット
    if (files.length === 0) return

    setError('')
    const errors: string[] = []
    let first: CurrentSong | null = null

    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const label = files.length > 1 ? `（${i + 1}/${files.length}曲目）` : ''
      setRefProgress(null)
      setAnalyzeProgress(null)
      setBusy(`音源を読み込み中…${label}`)
      try {
        const buf = await decodeToBuffer(file, (p) => setRefProgress(p))
        setRefProgress(null)
        setBusy(`音程を解析中…${label}`)
        setAnalyzeProgress(0)
        const contour = await toContour(buf, (p) => setAnalyzeProgress(p))
        const meta = await addSong(file.name, file, contour, buf.duration)
        if (!first) first = { id: meta.id, name: meta.name, blob: file, contour }
      } catch (err) {
        errors.push(`${file.name}: ${(err as Error).message}`)
      }
    }

    setBusy('')
    setRefProgress(null)
    setAnalyzeProgress(null)
    await refreshSongs()
    if (first) {
      resetResults()
      setCurrent(first)
    }
    if (errors.length) {
      setError(
        '一部の曲を追加できませんでした（別形式 mp3/m4a/wav や別ファイルでお試しを）:\n' + errors.join('\n')
      )
    }
  }

  async function selectSong(id: string) {
    setError('')
    setBusy('曲を読み込み中…')
    try {
      const s = await getSong(id)
      if (!s) {
        setError('曲が見つかりませんでした。')
        return
      }
      resetResults()
      setCurrent({ id: s.id, name: s.name, blob: s.blob, contour: s.contour })
    } catch (err) {
      setError('曲の読み込みに失敗しました: ' + (err as Error).message)
    } finally {
      setBusy('')
    }
  }

  async function removeSong(id: string) {
    await deleteSong(id)
    if (current?.id === id) {
      setCurrent(null)
      resetResults()
    }
    refreshSongs()
  }

  // カラオケで歌い終わった → 採点＆アドバイス
  // keyShift: キー変更した半音数。お手本も同じだけ移調して比較する。
  async function onSang(uc: Contour, keyShift = 0) {
    if (!current) return
    const refUsed = keyShift ? transposeContour(current.contour, keyShift) : current.contour
    setUserContour(uc)
    setScoredRef(refUsed)
    const cmp = compareContours(uc, refUsed)
    setComparison(cmp)
    const sc = scoreSong(uc, refUsed, cmp, mode)
    setScore(sc)
    const rb = makeAdvice(cmp)
    setRuleAdvice(rb)

    const item: HistoryItem = {
      id: current.id + ':' + uc.duration.toFixed(2) + ':' + nowStamp(),
      date: new Date().toLocaleString('ja-JP'),
      song: current.name,
      meanAbsCents: cmp.meanAbsCents,
      inTuneRatio: cmp.inTuneRatio,
      score: sc.total,
      mode: sc.mode,
    }
    saveHistory([item, ...history])

    // 結果へスクロール
    setTimeout(() => resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)

    // AI 講評（キーがあれば）。失敗してもルールベースが残る。
    if (hasApiKey()) {
      setAiState('loading')
      setAiError('')
      try {
        const adv = await generateAiAdvice(cmp, sc, current.name, uc, refUsed, keyShift)
        setAiAdvice(adv)
        setAiState('done')
      } catch (err) {
        setAiState('error')
        setAiError((err as Error).message)
      }
    } else {
      setAiState('off')
    }
  }

  // --- 録音（音源を流さずに歌って採点） ---
  async function startRecording() {
    setError('')
    try {
      const rec = new Recorder()
      await rec.start()
      recorderRef.current = rec
      setRecStatus('recording')
    } catch {
      setError('マイクを使えませんでした。ブラウザのマイク許可を確認してください。')
      setRecStatus('idle')
    }
  }

  async function stopRecording() {
    const rec = recorderRef.current
    if (!rec || !current) return
    setRecStatus('analyzing')
    try {
      const blob = await rec.stop()
      recorderRef.current = null
      if (userAudioUrl) URL.revokeObjectURL(userAudioUrl)
      setUserAudioUrl(URL.createObjectURL(blob))
      const buf = await decodeToBuffer(blob)
      const contour = await toContour(buf)
      await onSang(contour)
    } catch (err) {
      setError('解析に失敗しました: ' + (err as Error).message)
    } finally {
      setRecStatus('idle')
    }
  }

  function saveKey() {
    setApiKey(keyInput.trim())
    setKeySaved(hasApiKey())
    setKeyInput('')
  }
  function clearKey() {
    setApiKey('')
    setKeySaved(false)
    setKeyInput('')
  }

  // 検索で曲を絞り込み（曲名に部分一致、大文字小文字を無視）
  const q = query.trim().toLowerCase()
  const filteredSongs = q ? songs.filter((s) => s.name.toLowerCase().includes(q)) : songs

  // 表示するアドバイス（AI優先・無ければルールベース）
  const summaryText = aiAdvice?.commentary ?? ruleAdvice?.summary ?? ''
  const tendencies = aiAdvice?.tendencies ?? ruleAdvice?.tendencies ?? []
  const drills = aiAdvice?.drills ?? ruleAdvice?.drills ?? []

  return (
    <div className="app">
      <header className="hero">
        <h1>🎤 歌コーチ</h1>
        <p className="tagline">音源を流しながら音程バーで歌って、その場で採点＆AIコーチング。</p>
        <div className="mode-toggle" role="group" aria-label="採点モード">
          {(['joysound', 'dam'] as const).map((m) => (
            <button
              key={m}
              className={'mode-btn' + (mode === m ? ' active' : '')}
              onClick={() => changeMode(m)}
              aria-pressed={mode === m}
            >
              {MODE_LABELS[m]}
            </button>
          ))}
        </div>
        <p className="mode-note">※ メーカーの採点方式は非公開です。これは各機種“風”の独自判定で、実機の点数とは一致しません。</p>
      </header>

      {/* 1. 曲ライブラリ */}
      <section className="card">
        <h2>1. 曲をえらぶ・追加する</h2>
        <p className="hint">
          お手本の音源を追加すると、この端末内にたまっていきます（外部には送信しません）。
          mp3 / m4a / wav のほか、写真フォルダの動画（mov / mp4）もOK。
        </p>
        <label className="file-btn">
          ＋ 曲を追加（複数まとめてOK）
          <input type="file" accept="audio/*,video/*" multiple onChange={onPickReference} hidden />
        </label>
        {refProgress != null && (
          <div className="ref-progress">
            📥 音源を読み込み中… {Math.round(refProgress * 100)}%
            <div className="pbar">
              <div className="pbar-fill" style={{ width: `${Math.round(refProgress * 100)}%` }} />
            </div>
          </div>
        )}
        {analyzeProgress != null && (
          <div className="ref-progress">
            🎵 音程を解析中… {Math.round(analyzeProgress * 100)}%
            <div className="pbar">
              <div className="pbar-fill" style={{ width: `${Math.round(analyzeProgress * 100)}%` }} />
            </div>
          </div>
        )}
        {busy && refProgress == null && analyzeProgress == null && (
          <div className="ref-progress">{busy}</div>
        )}

        {songs.length > 0 && (
          <div className="search-row">
            <input
              type="search"
              className="search-input"
              placeholder="🔍 曲を検索（曲名で絞り込み）"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button className="search-clear" onClick={() => setQuery('')} title="クリア">
                ×
              </button>
            )}
          </div>
        )}

        {songs.length > 0 ? (
          filteredSongs.length > 0 ? (
          <ul className="song-list">
            {filteredSongs.map((s) => (
              <li key={s.id} className={'song' + (current?.id === s.id ? ' active' : '')}>
                <button className="song-pick" onClick={() => selectSong(s.id)}>
                  <span className="song-name">🎵 {s.name}</span>
                  <span className="song-dur">{fmtTime(s.duration)}</span>
                </button>
                <button className="song-del" title="削除" onClick={() => removeSong(s.id)}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          ) : (
            <p className="hint">「{query}」に一致する曲はありません。</p>
          )
        ) : (
          <p className="hint">まだ曲がありません。上のボタンから最初の1曲を追加してください。</p>
        )}
      </section>

      {error && <div className="error">{error}</div>}

      {/* 2. カラオケ歌唱 */}
      {current && (
        <section className="card">
          <h2>2. 音程バーに沿って歌う</h2>
          <KaraokePlayer
            key={current.id}
            name={current.name}
            blob={current.blob}
            contour={current.contour}
            onComplete={onSang}
            onExit={() => setCurrent(null)}
          />

          <div className="rec-alt">
            <p className="hint">または、音源を流さずに自分だけで歌って録音・採点する：</p>
            <div className="rec-controls">
              {recStatus === 'recording' ? (
                <button className="btn rec-stop" onClick={stopRecording}>
                  ⏹ 停止して採点
                </button>
              ) : (
                <button
                  className="btn rec-start"
                  onClick={startRecording}
                  disabled={recStatus === 'analyzing'}
                >
                  ⏺ 録音だけする
                </button>
              )}
              {recStatus === 'recording' && <span className="rec-dot">録音中…</span>}
              {recStatus === 'analyzing' && <span className="analyzing">解析中…</span>}
            </div>
            {userAudioUrl && <audio className="player" controls src={userAudioUrl} />}
          </div>
        </section>
      )}

      {/* 結果 */}
      <div ref={resultRef} />

      {userContour && current && (
        <section className="card">
          <h2>ズレの可視化</h2>
          <PitchChart user={userContour} ref={scoredRef ?? current.contour} />
        </section>
      )}

      {score && (
        <section className="card score-card">
          <h2>採点結果（{score.modeLabel}）</h2>
          <div className="score-total">
            <span className="score-num">{score.total.toFixed(1)}</span>
            <span className="score-unit">点</span>
          </div>
          <div className="score-items">
            {score.items.map((it) => (
              <div className="score-item" key={it.key}>
                <div className="score-item-head">
                  <span className="score-item-label">{it.label}</span>
                  <span className="score-item-value">{it.value.toFixed(0)}</span>
                </div>
                <div className="score-bar">
                  <div className="score-bar-fill" style={{ width: `${it.value}%` }} />
                </div>
                {it.detail && <div className="score-item-detail">{it.detail}</div>}
              </div>
            ))}
          </div>
          <p className="hint">モードを切り替えると、録り直さずに採点項目が切り替わります。</p>
        </section>
      )}

      {comparison && (summaryText || aiState === 'loading') && (
        <section className="card result">
          <h2>
            講評とアドバイス
            {aiState === 'done' && <span className="ai-badge">AI</span>}
          </h2>

          {aiState === 'loading' && <p className="summary">🤖 AIコーチが講評を考え中…</p>}
          {aiState === 'error' && (
            <p className="hint ai-fallback">
              AI講評を取得できませんでした（{aiError}）。ルールベースのアドバイスを表示します。
            </p>
          )}
          {aiState === 'off' && (
            <p className="hint ai-fallback">
              「設定」でAPIキーを入れると、AIコーチが曲ごとの講評を書きます。いまはルールベースのアドバイスです。
            </p>
          )}

          {summaryText && <p className="summary">{summaryText}</p>}

          {aiAdvice && (
            <div className="key-rec">
              <div className="key-rec-main">
                🎚 おすすめキー：
                {aiAdvice.recommendedKeyShift === 0 ? (
                  <strong>今のキーがちょうど良さそう</strong>
                ) : (
                  <strong>
                    今より {aiAdvice.recommendedKeyShift > 0 ? '＋' : '−'}
                    {Math.abs(aiAdvice.recommendedKeyShift)}
                    {Math.abs(aiAdvice.recommendedKeyShift) >= 12 ? '（約1オクターブ）' : '半音'}
                    {aiAdvice.recommendedKeyShift > 0 ? ' 上げる' : ' 下げる'}
                  </strong>
                )}
              </div>
              {aiAdvice.keyReason && <div className="key-rec-reason">{aiAdvice.keyReason}</div>}
            </div>
          )}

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

          {tendencies.length > 0 && (
            <>
              <h3>あなたの傾向</h3>
              <ul>
                {tendencies.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            </>
          )}

          {drills.length > 0 && (
            <>
              <h3>おすすめ練習メニュー</h3>
              <ul className="drills">
                {drills.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {/* 設定（APIキー） */}
      <section className="card">
        <button className="settings-toggle" onClick={() => setShowSettings((v) => !v)}>
          ⚙ 設定（AIコーチのAPIキー） {showSettings ? '▲' : '▼'}
        </button>
        {showSettings && (
          <div className="settings-body">
            <p className="hint">
              Anthropic の API キーを入れると、採点後にAIが講評と練習メニューを書きます。
              キーはこの端末のブラウザ内だけに保存され、外部サーバーには送りません（Anthropic へは直接送信されます）。
              キーは <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">console.anthropic.com</a> で発行できます。
            </p>
            <div className="key-row">
              <input
                type="password"
                className="key-input"
                placeholder={keySaved ? '保存済み（変更する場合のみ入力）' : 'sk-ant-...'}
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
              />
              <button className="btn key-save" onClick={saveKey} disabled={!keyInput.trim()}>
                保存
              </button>
              {keySaved && (
                <button className="btn key-clear" onClick={clearKey}>
                  削除
                </button>
              )}
            </div>
            <p className="hint">{keySaved ? '✓ キーは保存されています。' : 'キーは未設定です（ルールベースのアドバイスのみ）。'}</p>
          </div>
        )}
      </section>

      {history.length > 0 && (
        <section className="card">
          <h2>これまでの記録</h2>
          <ul className="history">
            {history.map((h) => (
              <li key={h.id}>
                <span className="h-date">
                  {h.date}
                  {h.song ? ` ・ ${h.song}` : ''}
                </span>
                <span className="h-score">
                  {h.score != null && (
                    <strong className="h-points">
                      {h.score.toFixed(1)}点{h.mode ? `（${MODE_LABELS[h.mode]}）` : ''}
                    </strong>
                  )}
                  ズレ {Math.round(h.meanAbsCents)}¢ / 合致 {Math.round(h.inTuneRatio * 100)}%
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="foot">
        歌コーチ — 音程解析はブラウザ内で完結。AI講評を使うときだけ Anthropic に送信されます。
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

// お手本カーブを n 半音だけ移調する（キー変更ぶんを採点でも揃えるため）
function transposeContour(c: Contour, semitones: number): Contour {
  const r = Math.pow(2, semitones / 12)
  return {
    duration: c.duration,
    points: c.points.map((p) => ({
      ...p,
      midi: p.midi == null ? null : p.midi + semitones,
      hz: p.hz == null ? null : p.hz * r,
    })),
  }
}

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec <= 0) return ''
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

let stampSeq = 0
function nowStamp(): string {
  stampSeq += 1
  return String(Math.floor(performance.timeOrigin + performance.now())) + '-' + stampSeq
}
