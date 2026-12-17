import { useEffect, useRef, useState } from 'react'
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
  const [error, setError] = useState<string>('')

  const [userContour, setUserContour] = useState<Contour | null>(null)
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [score, setScore] = useState<ScoreResult | null>(null)
  const [ruleAdvice, setRuleAdvice] = useState<ReturnType<typeof makeAdvice> | null>(null)
  const [aiAdvice, setAiAdvice] = useState<AiAdvice | null>(null)
  const [aiState, setAiState] = useState<'off' | 'loading' | 'done' | 'error'>('off')
  const [aiError, setAiError] = useState<string>('')

  const [history, setHistory] = useState<HistoryItem[]>([])
  const [query, setQuery] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  const [keyInput, setKeyInput] = useState('')
  const [keySaved, setKeySaved] = useState(hasApiKey())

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
    if (userContour && current && comparison) {
      setScore(scoreSong(userContour, current.contour, comparison, mode))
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
    setComparison(null)
    setScore(null)
    setRuleAdvice(null)
    setAiAdvice(null)
    setAiState('off')
    setAiError('')
  }

  // ファイル選択 → 解析 → ライブラリに保存 → その曲を選択
  async function onPickReference(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setError('')
    setBusy('曲を解析して登録中…')
    setRefProgress(null)
    try {
      const buf = await decodeToBuffer(file, (p) => setRefProgress(p))
      const contour = await toContour(buf)
      const meta = await addSong(file.name, file, contour, buf.duration)
      await refreshSongs()
      resetResults()
      setCurrent({ id: meta.id, name: meta.name, blob: file, contour })
    } catch (err) {
      setError(
        'この音源は読み込めませんでした。別の形式（mp3 / m4a / wav）や別の動画で試してみてください。詳細: ' +
          (err as Error).message
      )
    } finally {
      setBusy('')
      setRefProgress(null)
      e.target.value = ''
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
  async function onSang(uc: Contour) {
    if (!current) return
    setUserContour(uc)
    const cmp = compareContours(uc, current.contour)
    setComparison(cmp)
    const sc = scoreSong(uc, current.contour, cmp, mode)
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
        const adv = await generateAiAdvice(cmp, sc, current.name)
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
          ＋ 曲を追加（ファイル／動画）
          <input type="file" accept="audio/*,video/*" onChange={onPickReference} hidden />
        </label>
        {refProgress != null && (
          <div className="ref-progress">
            🎬 動画から音声を取り込み中… {Math.round(refProgress * 100)}%
            <span className="hint"> （高速取り込み中。曲の長さの約1/3でおわります）</span>
          </div>
        )}
        {busy && refProgress == null && <div className="ref-progress">{busy}</div>}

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
        </section>
      )}

      {/* 結果 */}
      <div ref={resultRef} />

      {userContour && current && (
        <section className="card">
          <h2>ズレの可視化</h2>
          <PitchChart user={userContour} ref={current.contour} />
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
