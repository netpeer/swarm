import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { equalBytes } from '@noble/post-quantum/utils.js'
import { namespaceKey } from '../namespace.js'
import { PQ_SESSION_SUITE, type SessionProvider } from './required-session.js'

const utf8 = new TextEncoder()
const DOMAIN = utf8.encode('netpeer:SPQ:experimental:1')
const SIGN_CONTEXT = utf8.encode('netpeer:SPQ:experimental:1:signature')
const MAGIC = Uint8Array.of(83, 80, 81, 49)
const PUBLIC = 2592, KEM_PUBLIC = 1568, SIGNATURE = 4627
const HELLO_BODY = 5 + 32 + PUBLIC + KEM_PUBLIC
const HELLO_SIZE = HELLO_BODY + SIGNATURE
const MAX_PLAIN = 8 * 1024 * 1024
const MAX_RECORDS = 2 ** 20, MAX_BYTES = 2 ** 30

function concat(...values: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(values.reduce((sum, value) => sum + value.length, 0))
  let offset = 0
  for (const value of values) { out.set(value, offset); offset += value.length }
  return out
}
function packed(...values: Uint8Array[]) {
  return concat(...values.map(value => {
    const length = new Uint8Array(4)
    new DataView(length.buffer).setUint32(0, value.length)
    return concat(length, value)
  }))
}
function random(size: number) { return globalThis.crypto.getRandomValues(new Uint8Array(size)) }
function recordId(value: string) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('Invalid PQ message ID')
  const bytes = utf8.encode(value)
  if (bytes.length > 1024) throw new Error('Invalid PQ message ID')
  return bytes
}
function header(type: number) { return concat(MAGIC, Uint8Array.of(type)) }
function checkPeerId(id: string) {
  if (typeof id !== 'string' || !/^pq-peer1:[0-9a-f]{128}$/.test(id)) throw new Error('SPQ requires a self-certifying PQ routing ID')
}
export function pqRoutingId(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== PUBLIC) throw new Error('Invalid ML-DSA-87 public key')
  return 'pq-peer1:' + bytesToHex(sha512(packed(DOMAIN, utf8.encode('routing-id'), publicKey)))
}
export type PqSessionIdentity = { readonly publicKey: Uint8Array; sign(message: Uint8Array): Uint8Array | Promise<Uint8Array> }

/** Host/session identity, separate from a wallet/validator account. Persist the
 * seed using the host's encrypted credential store; never put it in discovery. */
export function createPqSessionIdentity(seed?: Uint8Array): PqSessionIdentity & { readonly peerId: string; destroy(): void } {
  if (seed !== undefined && (!(seed instanceof Uint8Array) || seed.length !== 32)) throw new Error('Session identity seed must contain 32 bytes')
  const material = seed ? seed.slice() : random(32)
  const keys = ml_dsa87.keygen(material)
  material.fill(0)
  let destroyed = false
  return {
    get publicKey() { return keys.publicKey.slice() },
    peerId: pqRoutingId(keys.publicKey),
    sign(message) {
      if (destroyed) throw new Error('Session identity is destroyed')
      return ml_dsa87.sign(message, keys.secretKey, { context: SIGN_CONTEXT })
    },
    destroy() { destroyed = true; keys.secretKey.fill(0) }
  }
}

/** SPQ/1 is an experimental composition, NOT TLS/Noise, a standard, or an audit.
 * Explicit opt-in is mandatory. Applications still decide peer authorization. */
export function createPqSessionProvider(options: { identity: PqSessionIdentity; allowExperimental: true }): SessionProvider & { readonly peerId: string } {
  if (options?.allowExperimental !== true) throw new Error('Experimental SPQ provider requires explicit opt-in')
  const identity = options.identity
  const publicKey = identity.publicKey.slice()
  const peerId = pqRoutingId(publicKey)
  if (typeof identity.sign !== 'function') throw new Error('PQ session signer is missing')
  return { suite: PQ_SESSION_SUITE, peerId, create(context) {
    const { localPeerId, remotePeerId } = context
    checkPeerId(localPeerId); checkPeerId(remotePeerId)
    if (localPeerId !== peerId || localPeerId === remotePeerId) throw new Error('PQ routing identity mismatch')
    const namespace = Object.freeze({ ...context.namespace })
    const initiator = localPeerId < remotePeerId
    const i = initiator ? localPeerId : remotePeerId, r = initiator ? remotePeerId : localPeerId
    const binding = packed(DOMAIN, utf8.encode(PQ_SESSION_SUITE), utf8.encode(namespaceKey(namespace)), utf8.encode(i), utf8.encode(r))
    let phase: 'new' | 'client-sent' | 'server-sent' | 'client-confirmed' | 'ready' | 'closed' = 'new'
    let clientHello: Uint8Array | undefined, transcript: Uint8Array | undefined
    let kemSecret: Uint8Array | undefined, tx: CryptoKey | undefined, rx: CryptoKey | undefined
    let finishI: Uint8Array | undefined, finishR: Uint8Array | undefined
    let pendingShared: Uint8Array | undefined
    let txSequence = 0n, rxSequence = 0n, txBytes = 0, rxBytes = 0
    let resolveReady!: (value: { peerId: string; namespace: typeof namespace; suite: typeof PQ_SESSION_SUITE }) => void
    let rejectReady!: (error: Error) => void
    const ready = new Promise<{ peerId: string; namespace: typeof namespace; suite: typeof PQ_SESSION_SUITE }>((resolve, reject) => {
      resolveReady = resolve; rejectReady = reject
    })
    void ready.catch(() => {})
    const alive = () => { if (phase === 'closed') throw new Error('PQ session is closed') }
    const destroy = () => {
      phase = 'closed'
      kemSecret?.fill(0); finishI?.fill(0); finishR?.fill(0)
      pendingShared?.fill(0); pendingShared = undefined
      kemSecret = finishI = finishR = undefined; tx = rx = undefined
      clientHello = transcript = undefined
      rejectReady(new Error('PQ session is closed'))
    }
    const fail = (error: unknown): never => { destroy(); throw error instanceof Error ? error : new Error('PQ session failed') }
    const sign = async (message: Uint8Array) => {
      const signature = await identity.sign(message.slice())
      alive()
      if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE ||
        !ml_dsa87.verify(signature, message, publicKey, { context: SIGN_CONTEXT })) throw new Error('Invalid local PQ session signature')
      return signature
    }
    const verify = (frame: Uint8Array, message: Uint8Array) => {
      const key = frame.subarray(37, 37 + PUBLIC)
      if (pqRoutingId(key) !== remotePeerId ||
        !ml_dsa87.verify(frame.subarray(HELLO_BODY), message, key, { context: SIGN_CONTEXT }))
        throw new Error('PQ peer authentication failed')
    }
    const derive = async (secret: Uint8Array, serverHello: Uint8Array) => {
      let keys: Uint8Array | undefined
      try {
        transcript = sha512(packed(binding, clientHello!, serverHello))
        keys = hkdf(sha512, secret, transcript, packed(DOMAIN, utf8.encode('traffic-and-finished')), 128)
        const [iKey, rKey] = await Promise.all([
          crypto.subtle.importKey('raw', keys.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']),
          crypto.subtle.importKey('raw', keys.slice(32, 64), 'AES-GCM', false, ['encrypt', 'decrypt'])
        ])
        alive()
        tx = initiator ? iKey : rKey; rx = initiator ? rKey : iKey
        finishI = keys.slice(64, 96); finishR = keys.slice(96, 128)
      } finally { keys?.fill(0); secret.fill(0); kemSecret?.fill(0); kemSecret = undefined }
    }
    const finished = (key: Uint8Array, role: number) => hmac(sha512, key, packed(binding, transcript!, Uint8Array.of(role)))
    const complete = () => {
      alive(); phase = 'ready'; finishI?.fill(0); finishR?.fill(0); finishI = finishR = undefined
      clientHello = undefined
      resolveReady({ peerId: remotePeerId, namespace, suite: PQ_SESSION_SUITE })
    }
    let started = false, receiving = false, sealing = false, opening = false
    return {
      ready,
      async start() {
        alive()
        if (started) return
        started = true
        if (!initiator) return
        try {
          const kem = ml_kem1024.keygen()
          kemSecret = kem.secretKey
          const body = concat(header(1), random(32), publicKey, kem.publicKey)
          const signature = await sign(packed(binding, utf8.encode('client'), body))
          alive(); phase = 'client-sent'; clientHello = concat(body, signature)
          context.sendHandshake(clientHello.slice())
        } catch (error) { fail(error) }
      },
      async receiveHandshake(input) {
        alive()
        if (receiving) return fail(new Error('Concurrent PQ handshake processing'))
        receiving = true
        try {
          if (!(input instanceof Uint8Array) || input.length < 5 || input.length > HELLO_SIZE || !equalBytes(input.subarray(0, 4), MAGIC))
            throw new Error('Invalid PQ handshake frame')
          const frame = input.slice(), type = frame[4]
          if (!initiator && phase === 'new' && type === 1 && frame.length === HELLO_SIZE) {
            verify(frame, packed(binding, utf8.encode('client'), frame.subarray(0, HELLO_BODY)))
            clientHello = frame
            const encapsulated = ml_kem1024.encapsulate(frame.subarray(37 + PUBLIC, HELLO_BODY))
            pendingShared = encapsulated.sharedSecret
            try {
              const body = concat(header(2), random(32), publicKey, encapsulated.cipherText)
              const signature = await sign(packed(binding, utf8.encode('server'), clientHello, body))
              const serverHello = concat(body, signature)
              await derive(encapsulated.sharedSecret, serverHello)
              alive(); phase = 'server-sent'; context.sendHandshake(serverHello)
            } finally { encapsulated.sharedSecret.fill(0); pendingShared = undefined }
          } else if (initiator && phase === 'client-sent' && type === 2 && frame.length === HELLO_SIZE) {
            verify(frame, packed(binding, utf8.encode('server'), clientHello!, frame.subarray(0, HELLO_BODY)))
            const shared = ml_kem1024.decapsulate(frame.subarray(37 + PUBLIC, HELLO_BODY), kemSecret!)
            await derive(shared, frame)
            alive(); phase = 'client-confirmed'; context.sendHandshake(concat(header(3), finished(finishI!, 3)))
          } else if (!initiator && phase === 'server-sent' && type === 3 && frame.length === 69) {
            if (!equalBytes(frame.subarray(5), finished(finishI!, 3))) throw new Error('Invalid PQ client key confirmation')
            context.sendHandshake(concat(header(4), finished(finishR!, 4))); complete()
          } else if (initiator && phase === 'client-confirmed' && type === 4 && frame.length === 69) {
            if (!equalBytes(frame.subarray(5), finished(finishR!, 4))) throw new Error('Invalid PQ server key confirmation')
            complete()
          } else throw new Error('Unexpected, replayed or downgraded PQ handshake frame')
        } catch (error) { fail(error) } finally { receiving = false }
      },
      async seal(data, messageId) {
        if (phase !== 'ready' || sealing) throw new Error('PQ session is not ready or concurrent seal')
        sealing = true
        try {
          if (!(data instanceof Uint8Array) || data.length === 0 || data.length > MAX_PLAIN ||
            txSequence >= BigInt(MAX_RECORDS) || txBytes + data.length > MAX_BYTES) throw new Error('PQ traffic limit exceeded; reconnect required')
          const sequence = txSequence++
          const seq = new Uint8Array(8); new DataView(seq.buffer).setBigUint64(0, sequence)
          const direction = Uint8Array.of(initiator ? 0 : 1)
          const nonce = concat(Uint8Array.of(0, 0, 0), direction, seq)
          const aad = packed(binding, transcript!, direction, recordId(messageId), seq)
          const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, tx!, data.slice()))
          alive(); txBytes += data.length
          return concat(seq, encrypted)
        } catch (error) { return fail(error) } finally { sealing = false }
      },
      async open(data, messageId) {
        if (phase !== 'ready' || opening) throw new Error('PQ session is not ready or concurrent open')
        opening = true
        try {
          if (!(data instanceof Uint8Array) || data.length < 25 || data.length > MAX_PLAIN + 24 ||
            rxSequence >= BigInt(MAX_RECORDS) || rxBytes + data.length - 24 > MAX_BYTES) throw new Error('Invalid PQ record length or traffic limit')
          const frame = data.slice(), seq = frame.slice(0, 8)
          if (new DataView(seq.buffer).getBigUint64(0) !== rxSequence) throw new Error('Replayed or out-of-order PQ record')
          const direction = Uint8Array.of(initiator ? 1 : 0)
          const nonce = concat(Uint8Array.of(0, 0, 0), direction, seq)
          const aad = packed(binding, transcript!, direction, recordId(messageId), seq)
          const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, rx!, frame.slice(8)))
          alive(); rxSequence++; rxBytes += plain.length
          return plain
        } catch (error) { return fail(error) } finally { opening = false }
      }, destroy
    }
  } }
}
