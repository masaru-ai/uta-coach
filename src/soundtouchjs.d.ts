declare module 'soundtouchjs' {
  // 必要な範囲だけの最小型定義（soundtouchjs は型を同梱していないため）
  export class PitchShifter {
    constructor(context: BaseAudioContext, buffer: AudioBuffer, bufferSize: number, onEnd?: () => void)
    tempo: number // 1=等倍。<1で遅く（音程は保つ）
    rate: number
    pitch: number
    pitchSemitones: number // +で上へ移調（テンポは保つ）
    readonly percentagePlayed: number // 0〜100
    readonly timePlayed: number // 原曲時間(秒)
    readonly duration: number
    readonly node: AudioNode
    connect(node: AudioNode): void
    disconnect(): void
    on(event: 'play', cb: (detail: { timePlayed: number; percentagePlayed: number }) => void): void
    off(event?: string | null): void
  }
}
