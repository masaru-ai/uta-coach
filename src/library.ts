import type { Contour } from './audio/analyze'

// =============================================================
// 曲ライブラリ（IndexedDB）
//
// 追加した曲（音源そのもの＋抽出済みの音程コントゥア）を端末内に保存し、
// 次回も選べるようにためておく。音源は数MBになるので localStorage ではなく
// IndexedDB に Blob のまま入れる。外部には一切送信しない。
// =============================================================

export interface Song {
  id: string
  name: string
  addedAt: number
  duration: number
  blob: Blob // 元音源（再生用）
  contour: Contour // お手本の音程カーブ（音程バー・採点用）
}

// 一覧表示用（重い blob/contour を含まない軽量メタ）
export interface SongMeta {
  id: string
  name: string
  addedAt: number
  duration: number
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
        t.oncomplete = () => db.close()
      })
  )
}

// id は時刻ベースではなく内容ベース（同じ曲の重複登録を避ける）
function makeId(name: string, duration: number): string {
  return `${name}__${duration.toFixed(2)}`
}

export async function addSong(
  name: string,
  blob: Blob,
  contour: Contour,
  duration: number
): Promise<SongMeta> {
  const song: Song = {
    id: makeId(name, duration),
    name,
    addedAt: nowSeqId(),
    duration,
    blob,
    contour,
  }
  await tx('readwrite', (s) => s.put(song))
  return { id: song.id, name: song.name, addedAt: song.addedAt, duration: song.duration }
}

export async function listSongs(): Promise<SongMeta[]> {
  const all = await tx<Song[]>('readonly', (s) => s.getAll() as IDBRequest<Song[]>)
  return all
    .map((s) => ({ id: s.id, name: s.name, addedAt: s.addedAt, duration: s.duration }))
    .sort((a, b) => b.addedAt - a.addedAt)
}

export async function getSong(id: string): Promise<Song | undefined> {
  return tx<Song | undefined>('readonly', (s) => s.get(id) as IDBRequest<Song | undefined>)
}

export async function deleteSong(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id) as unknown as IDBRequest<unknown>)
}

// addedAt を単調増加の連番にする（Date.now 相当。並べ替え用の整数で十分）
let seq = 0
function nowSeqId(): number {
  // ミリ秒の実時刻が使えればそれを、だめでも単調増加の値を返す
  const base = typeof performance !== 'undefined' ? Math.floor(performance.timeOrigin + performance.now()) : 0
  seq += 1
  return base + seq
}
