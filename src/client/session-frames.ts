import { HANDSHAKE_ID } from './required-session.js'
// Bounded binary-only reassembly before any session provider sees a frame.
export class SessionFrames {
  #pending = new Map<string, { size: number; count: number; chunks: Map<number, Uint8Array>; timer: ReturnType<typeof setTimeout> }>()
  #reserved = 0
  constructor(private fail: (error: Error) => void) {}
  receive(input: unknown): { id: string; data: Uint8Array } | undefined {
    const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input
    if (!(bytes instanceof Uint8Array) || bytes.length < 20 || bytes.length > 65536) throw new Error('Invalid secure binary frame')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const flags = view.getUint8(1), size = view.getUint32(2, true), index = view.getUint32(6, true),
      count = view.getUint32(10, true), expectedCrc = view.getUint32(14, true), idLength = view.getUint16(18, true)
    if (view.getUint8(0) !== 1 || flags !== (count > 1 ? 1 : 0) || size < 1 || size > 16 * 1024 * 1024 ||
      count < 1 || count > 2048 || index >= count || idLength < 1 || idLength > 1024 || 20 + idLength >= bytes.length)
      throw new Error('Invalid secure frame header')
    const id = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, 20 + idLength))
    if (id === HANDSHAKE_ID && size > 32768) throw new Error('Oversized secure handshake')
    const chunk = bytes.subarray(20 + idLength)
    let crc = 0xffffffff
    for (const byte of chunk) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    if (((crc ^ 0xffffffff) >>> 0) !== expectedCrc || chunk.length > size) throw new Error('Corrupt secure frame')
    if (count === 1) {
      if (chunk.length !== size) throw new Error('Secure frame length mismatch')
      return { id, data: chunk.slice() }
    }
    let state = this.#pending.get(id)
    if (!state) {
      if (this.#pending.size >= 64 || this.#reserved + size > 16 * 1024 * 1024) throw new Error('Secure reassembly limit reached')
      state = { size, count, chunks: new Map(), timer: setTimeout(() => {
        this.destroy(); this.fail(new Error('Secure reassembly timed out'))
      }, 10000) }
      this.#reserved += size
      this.#pending.set(id, state)
    }
    if (state.size !== size || state.count !== count || state.chunks.has(index)) throw new Error('Inconsistent or duplicate secure fragment')
    state.chunks.set(index, chunk.slice())
    const received = [...state.chunks.values()].reduce((sum, part) => sum + part.length, 0)
    if (received > size) throw new Error('Secure reassembly overflow')
    if (state.chunks.size !== count) return
    if (received !== size) throw new Error('Secure reassembly length mismatch')
    const data = new Uint8Array(size)
    let offset = 0
    for (let i = 0; i < count; i++) { const part = state.chunks.get(i)!; data.set(part, offset); offset += part.length }
    clearTimeout(state.timer); this.#pending.delete(id); this.#reserved -= size
    return { id, data }
  }
  destroy() {
    for (const state of this.#pending.values()) clearTimeout(state.timer)
    this.#pending.clear(); this.#reserved = 0
  }
}
