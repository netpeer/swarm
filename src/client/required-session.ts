import type { Namespace } from '../namespace.js'
import { namespaceKey } from '../namespace.js'

export const SESSION_PROTOCOL_VERSION = 1
export const HANDSHAKE_ID = 'swarm:required-session:v1'
export const PQ_SESSION_SUITE = 'ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1'

export type SessionBinding = { peerId: string; namespace: Namespace; suite: typeof PQ_SESSION_SUITE }
/** Trusted local protocol implementation, NOT a capability advertised by Star. */
export type SessionProvider = {
  suite: typeof PQ_SESSION_SUITE
  create(context: { localPeerId: string; remotePeerId: string; namespace: Namespace;
    sendHandshake: (frame: Uint8Array) => void }): {
    ready: Promise<SessionBinding>
    start(): void | Promise<void>
    receiveHandshake(frame: Uint8Array): void | Promise<void>
    seal(data: Uint8Array, messageId: string): Promise<Uint8Array>
    open(data: Uint8Array, messageId: string): Promise<Uint8Array>
    destroy(): void
  }
}
export type RequiredSecurity = { mode: 'required-pq'; provider: SessionProvider }

export function assertRequiredSecurity(value: unknown): asserts value is RequiredSecurity {
  const config = value as RequiredSecurity
  if (!config || config.mode !== 'required-pq' || config.provider?.suite !== PQ_SESSION_SUITE ||
      typeof config.provider.create !== 'function') throw new Error('Required PQ session provider is missing or unsupported')
}

// Transport-independent dispatch gate. No application frame is released before
// authentication; a transport change always creates a fresh gate/session.
export class RequiredSession {
  #session: ReturnType<SessionProvider['create']>
  #closed = false
  #authenticated = false
  #timer: ReturnType<typeof setTimeout>
  #incoming = Promise.resolve()
  #outgoing = Promise.resolve()
  #queued = 0
  #count = 0
  #handshakesQueued = 0
  #rejectClosed!: (error: Error) => void
  #ready: Promise<void>
  #startup?: Promise<void>
  get authenticated() { return this.#authenticated && !this.#closed }

  constructor(config: RequiredSecurity, localPeerId: string, remotePeerId: string, namespace: Namespace,
    private sendRaw: (data: Uint8Array, id: string) => void | Promise<void>,
    private fail: (error: Error) => void, timeout = 10000) {
    assertRequiredSecurity(config)
    const snapshot = Object.freeze({ ...namespace })
    this.#session = config.provider.create({ localPeerId, remotePeerId, namespace: snapshot,
      sendHandshake: frame => {
        if (this.#closed) throw new Error('Session is closed')
        this.#bytes(frame, 32768)
        const write = this.#outgoing.then(() => this.sendRaw(frame, HANDSHAKE_ID))
        this.#outgoing = write.catch(error => this.#abort(error))
      } })
    this.#timer = setTimeout(() => this.#abort(new Error('PQ session authentication timed out')), timeout)
    const closed = new Promise<never>((_, reject) => { this.#rejectClosed = reject })
    this.#ready = Promise.race([this.#session.ready, closed]).then(binding => {
      if (this.#closed || binding.peerId !== remotePeerId || binding.suite !== PQ_SESSION_SUITE ||
          namespaceKey(binding.namespace) !== namespaceKey(snapshot)) throw new Error('PQ session binding mismatch')
    })
    void this.#ready.catch(error => this.#abort(error))
  }
  #bytes(data: Uint8Array, max = 16 * 1024 * 1024) {
    if (!(data instanceof Uint8Array) || data.length === 0 || data.length > max)
      throw new Error('Invalid or oversized PQ session frame')
  }
  #abort(error: unknown) {
    if (this.#closed) return
    this.destroy()
    this.fail(error instanceof Error ? error : new Error('PQ session failed'))
  }
  start() { return this.#startup ??= this.#start() }
  async #start() {
    try { await this.#session.start(); await this.#ready }
    catch (error) { this.#abort(error); throw error }
    if (this.#closed) throw new Error('PQ session is closed')
    this.#authenticated = true
    clearTimeout(this.#timer)
  }
  send(data: Uint8Array, id: string, send: (frame: Uint8Array) => void | Promise<unknown>) {
    if (typeof id !== 'string' || !id || new TextEncoder().encode(id).length > 1024)
      return Promise.reject(new Error('Invalid PQ message ID'))
    if (!this.authenticated || id === HANDSHAKE_ID) return Promise.reject(new Error('PQ peer is not authenticated or message ID is reserved'))
    try { this.#bytes(data) } catch (error) { return Promise.reject(error) }
    if (this.#count >= 64 || this.#queued + data.length > 16 * 1024 * 1024) return Promise.reject(new Error('PQ session queue is full'))
    const copy = data.slice()
    this.#queued += copy.length
    this.#count++
    const task = this.#outgoing.then(async () => {
      if (!this.authenticated) throw new Error('PQ session is closed')
      const sealed = await this.#session.seal(copy, id)
      this.#bytes(sealed)
      if (!this.authenticated) throw new Error('PQ session is closed')
      await send(sealed)
    }).finally(() => { this.#count--; this.#queued -= copy.length; copy.fill(0) })
    this.#outgoing = task.then(() => {}, error => this.#abort(error))
    return task
  }
  receive(data: Uint8Array, id: string, deliver: (plain: Uint8Array) => void) {
    try { this.#bytes(data, id === HANDSHAKE_ID ? 32768 : undefined) }
    catch (error) { this.#abort(error); return }
    if (this.#closed) return
    // No queue of unauthenticated application data or unbounded handshake work.
    if (id !== HANDSHAKE_ID && !this.authenticated && this.#handshakesQueued === 0) {
      this.#abort(new Error('Application data before PQ authentication')); return
    }
    if (this.#count >= 64 || this.#queued + data.length > 16 * 1024 * 1024) { this.#abort(new Error('PQ session queue is full')); return }
    const copy = data.slice()
    this.#queued += copy.length
    this.#count++
    if (id === HANDSHAKE_ID) this.#handshakesQueued++
    this.#incoming = this.#incoming.then(async () => {
      if (this.#closed) return
      if (id === HANDSHAKE_ID) {
        if (this.authenticated) throw new Error('Unexpected handshake after authentication')
        await this.#session.receiveHandshake(copy)
      } else {
        // A final handshake and the first encrypted record may arrive in the
        // same transport read. Process confirmation first, within existing bounds.
        await this.#ready
        if (!this.#startup) throw new Error('PQ transport has not started')
        await this.#startup
        const plain = await this.#session.open(copy, id)
        this.#bytes(plain)
        if (this.authenticated) deliver(plain)
      }
    }).catch(error => this.#abort(error)).finally(() => {
      if (id === HANDSHAKE_ID) this.#handshakesQueued--
      this.#count--; this.#queued -= copy.length; copy.fill(0)
    })
  }
  destroy() {
    if (this.#closed) return
    this.#closed = true
    this.#authenticated = false
    clearTimeout(this.#timer)
    this.#rejectClosed(new Error('PQ session is closed'))
    try { this.#session.destroy() } catch { /* Closed regardless of provider cleanup. */ }
  }
}
