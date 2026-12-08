// マイクから録音して Blob を返すシンプルなレコーダー。
// 録音後に analyze.ts でデコード・音程解析する（リアルタイム解析はしない）。

export class Recorder {
  private media: MediaRecorder | null = null
  private chunks: Blob[] = []
  private stream: MediaStream | null = null

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    })
    this.chunks = []
    const mime = pickMime()
    this.media = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined)
    this.media.ondataavailable = (e) => {
      if (e.data.size > 0) this.chunks.push(e.data)
    }
    this.media.start()
  }

  stop(): Promise<Blob> {
    return new Promise((resolve, reject) => {
      if (!this.media) return reject(new Error('録音が開始されていません'))
      this.media.onstop = () => {
        const blob = new Blob(this.chunks, { type: this.chunks[0]?.type || 'audio/webm' })
        this.cleanup()
        resolve(blob)
      }
      this.media.stop()
    })
  }

  private cleanup() {
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.media = null
  }
}

function pickMime(): string | null {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c
  }
  return null
}
