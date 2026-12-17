import type { Contour } from './audio/analyze'

// =============================================================
// 曲ライブラリ（IndexedDB）
//
// 追加した曲（音源＋抽出済みコントゥア）を端末内に保存し、次回も選べるよう貯める。
// 音源は iOS Safari 等で「Blob を IndexedDB に保存できない」不具合があるため、
// ArrayBuffer + MIME で保存し、読み出し時に Blob を復元する（互換性のため）。
// 外部には一切送信しない。
// =============================================================

export interface Song {
  id: string
  name: string
  addedAt: number
  duration: number
  blob: Blob // 元音源（再生用／復元済み）
  contour: Contour
}

export interface SongMeta {
  id: string
  name: string
  addedAt: number
  duration: number
}

// IndexedDB に実際に入れる形（Blob ではなく ArrayBuffer）
interface StoredSong {
  id: string
  name: string
  addedAt: number
  duration: number
  audio: ArrayBuffer
  mime: string
  contour: Contour
  blob?: Blob // 旧データ互換（以前は Blob で保存していた）
}

const DB_NAME = 'uta-coach-db'
const STORE = 'songs'
const VERSION = 1

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode)
        const store = t.objectStore(STORE)
        const req = fn(store)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
        t.onabort = () => reject(t.error)
        t.oncomplete = () => db.close()
      })
  )
}

function makeId(name: string, duration: number): string {
  return `${name}__${duration.toFixed(2)}`
}

export async function addSong(
  name: string,
  blob: Blob,
  contour: Contour,
  duration: number
): Promise<SongMeta> {
  const audio = await blob.arrayBuffer() // Blob ではなく ArrayBuffer で保存（iOS 互換）
  const song: StoredSong = {
    id: makeId(name, duration),
    name,
    addedAt: nowSeqId(),
    duration,
    audio,
    mime: blob.type || 'audio/mpeg',
    contour,
  }
  await tx('readwrite', (s) => s.put(song))
  return { id: song.id, name: song.name, addedAt: song.addedAt, duration: song.duration }
}

export async function listSongs(): Promise<SongMeta[]> {
  const all = await tx<StoredSong[]>('readonly', (s) => s.getAll() as IDBRequest<StoredSong[]>)
  return all
    .map((s) => ({ id: s.id, name: s.name, addedAt: s.addedAt, duration: s.duration }))
    .sort((a, b) => b.addedAt - a.addedAt)
}

export async function getSong(id: string): Promise<Song | undefined> {
  const s = await tx<StoredSong | undefined>('readonly', (st) => st.get(id) as IDBRequest<StoredSong | undefined>)
  if (!s) return undefined
  // 新形式(ArrayBuffer) → Blob 復元。旧形式(Blob 保存済み)はそのまま使う。
  const blob = s.audio ? new Blob([s.audio], { type: s.mime || 'audio/mpeg' }) : (s.blob as Blob)
  return { id: s.id, name: s.name, addedAt: s.addedAt, duration: s.duration, blob, contour: s.contour }
}

export async function deleteSong(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id) as unknown as IDBRequest<unknown>)
}

let seq = 0
function nowSeqId(): number {
  const base = typeof performance !== 'undefined' ? Math.floor(performance.timeOrigin + performance.now()) : 0
  seq += 1
  return base + seq
}
