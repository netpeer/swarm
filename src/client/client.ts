import { StarConnection } from './star-connection.js'
import { normalizeNamespace, namespaceKey, assertNetworkOptions, DISCOVERY_PROTOCOL_VERSION, type Namespace } from '../namespace.js'
import PubSub from '@vandeurenglenn/little-pubsub'
import WebRTCPeer from './webrtc-peer.js'
import WebTransportPeer from './webtransport-peer.js'
import CircuitPeer from './circuit-peer.js'
import '@vandeurenglenn/debug'
import { MAX_MESSAGE_SIZE, defaultOptions } from './constants.js'
import { Options } from '../types.js'
import { createDebugger } from '@vandeurenglenn/debug'
import { inflate } from 'pako'
import { normalizePeerAnnouncement } from './peer-announcement.js'
import { SessionFrames } from './session-frames.js'
import { RequiredSession, assertRequiredSecurity, HANDSHAKE_ID, SESSION_PROTOCOL_VERSION, type RequiredSecurity } from './required-session.js'

// Simple CRC32 implementation
const crc32 = (data: Uint8Array): number => {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

const debug = createDebugger('@netpeer/swarm/client')

type WrtcImplementation = {
  RTCPeerConnection: new (...args: unknown[]) => unknown
  RTCSessionDescription: new (...args: unknown[]) => unknown
  RTCIceCandidate: new (...args: unknown[]) => unknown
}

type WrtcBackendName = 'vandeurenglenn' | 'koush'

const isWrtcImplementation = (
  candidate: unknown
): candidate is WrtcImplementation => {
  if (!candidate || typeof candidate !== 'object') return false
  const wrtcCandidate = candidate as Partial<WrtcImplementation>
  return (
    typeof wrtcCandidate.RTCPeerConnection === 'function' &&
    typeof wrtcCandidate.RTCSessionDescription === 'function' &&
    typeof wrtcCandidate.RTCIceCandidate === 'function'
  )
}

type WrtcLoadResult = {
  backend: WrtcBackendName
  implementation: WrtcImplementation
}

type ClientTransportKind = 'webrtc' | 'webtransport'
type ConnectionTransportKind = ClientTransportKind | 'circuit'

type PeerTransportAttempt = {
  order: ConnectionTransportKind[]
  index: number
  star: any
  version: string
  initiator: boolean
  timeout?: ReturnType<typeof setTimeout>
}

type CircuitFallbackPayload = {
  id?: string
  data?: Uint8Array
}

type TransportMeta = {
  kind?: ClientTransportKind
  kinds?: ClientTransportKind[]
}

type PeerConnectionLike = {
  connected: boolean
  initiator: boolean
  peerId: string
  channelName: string
  on: (event: string, handler: (...args: unknown[]) => void) => unknown
  off: (event: string, handler: (...args: unknown[]) => void) => unknown
  signal: (signalData: unknown) => void
  destroy: () => void
  send: (data: Uint8Array, id?: string) => void | Promise<void>
  request: (data: Uint8Array, id?: string) => Promise<Uint8Array>
}

type CircuitRequestPayload = {
  to: string
  from: string
  id: string
  phase: 'request' | 'response'
  method?: string
  data?: unknown
  error?: string
}

type CircuitHandler = (
  payload: unknown,
  context: { from: string; method: string; id: string }
) => Promise<unknown> | unknown

type TransportAttemptEvent = {
  type:
    | 'attempt-started'
    | 'attempt-advanced'
    | 'attempt-timeout'
    | 'attempt-error'
    | 'connected'
    | 'attempts-exhausted'
  peerId: string
  transport: ConnectionTransportKind
  attemptIndex: number
  order: ConnectionTransportKind[]
  reason?: string
}

type ClientTestHooks = {
  skipInit?: boolean
  allowConnectWithoutStar?: boolean
  createPeer?: (args: {
    kind: ConnectionTransportKind
    peerId: string
    version: string
    initiator: boolean
    star?: string
    url?: string
  }) => PeerConnectionLike | null
  onTransportEvent?: (event: TransportAttemptEvent) => void
}

export default class Client {
  static readonly discoveryProtocolVersion = DISCOVERY_PROTOCOL_VERSION
  ready: Promise<void>
  #peerId
  static securityProtocolVersion = SESSION_PROTOCOL_VERSION
  #security?: RequiredSecurity
  #sessions = new WeakMap<object, RequiredSession>()
  #requests = new WeakMap<object, Map<string, {
    resolve(data: Uint8Array): void; reject(error: unknown): void
  }>>()
  #secureFrames = new WeakMap<object, SessionFrames>()
  #announcedSecurePeers = new WeakSet<object>()
  #connections: { [index: string]: PeerConnectionLike } = {}
  #stars: { [index: string]: StarConnection } = {}
  #starListeners: {
    [index: string]: { topic: string; handler: (...args: any[]) => void }[]
  } = {}
  #registeredStars = new Set<string>()
  #starPeers = new WeakMap<object,Set<string>>()
  #starTasks = new Map<string,Promise<StarConnection>>()
  #starRecoveryTimers = new Map<string,ReturnType<typeof setTimeout>>()
  #starRecoveryAttempts = new Map<string,number>()
  #starPings = new Set<StarConnection>()
  #starHealthTimer?: ReturnType<typeof setInterval>
  #starGeneration = 0
  #closed = false
  #recoverStars = false
  #reinitLock: Promise<void> | null = null
  #connectEvent = 'peer:connected'
  #supportedTransports: Set<ClientTransportKind> = new Set(['webrtc'])
  #preferredTransportKind: ClientTransportKind = 'webrtc'
  #wrtcBackend: WrtcBackendName = 'vandeurenglenn'
  #fallbackTransportOrder: ConnectionTransportKind[] = []
  #enableCircuitFallback = true
  #transportConnectTimeoutMs = 10_000
  #peerTransportAttempts: Map<string, PeerTransportAttempt> = new Map()
  #peerTransportKinds: Map<string, ConnectionTransportKind> = new Map()
  #fallbackCircuitMethod = 'swarm:fallback:send'
  #testHooks?: ClientTestHooks
  #webTransportUrlTemplate?: string
  #discoverWebTransport = true
  #relayUrls = new WeakMap<object, string>()
  #circuitHandlers: Map<string, CircuitHandler> = new Map()
  #serverDataHandlers = new Set<(data: unknown) => void>()
  #pendingCircuitRequests: Map<
    string,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
      timeout: ReturnType<typeof setTimeout>
      peerId: string
      starConnection: StarConnection
    }
  > = new Map()
  #circuitRequestTimeoutMs = 30_000
  #retryOptions = { retries: 5, factor: 2, minTimeout: 1000, maxTimeout: 30000 }
  id: string
  starsConfig: string[]
  socketClient: StarConnection
  readonly namespace: Readonly<Namespace>
  messageSize = 262144
  version: string

  #messagesToHandle = new WeakMap<object, Map<string, {
    chunks: Uint8Array[]; receivedBytes: number; expectedSize: number; expectedCount: number
  }>>()

  get peerId() {
    return this.#peerId
  }

  get connections() {
    return Object.fromEntries(Object.entries(this.#connections).filter(([, peer]) =>
      !this.#security || this.#sessions.get(peer)?.authenticated))
  }

  get peers() {
    return Object.entries(this.connections)
  }

  getPeer(peerId) {
    return this.connections[peerId]
  }

  constructor(options: Options) {
    if (options.security !== undefined) assertRequiredSecurity(options.security)
    if (!globalThis.pubsub) globalThis.pubsub = new PubSub()
    assertNetworkOptions(options)
    const { peerId, network, protocolVersion, connectEvent, stars } = {
      ...defaultOptions,
      ...options
    }
    this.#peerId = peerId
    this.#security = options.security
    this.namespace = normalizeNamespace({network,protocolVersion,...(options.chainId === undefined ? {} : {chainId:options.chainId})})
    this.version = this.namespace.protocolVersion
    this.#testHooks = options.testHooks
    this.#connectEvent = connectEvent
    this.starsConfig = stars

    const configuredKinds = options.transport?.kinds
      ? options.transport.kinds
      : options.transport?.kind
        ? [options.transport.kind]
        : (options.transport?.webtransport?.urlTemplate
            ? ['webrtc', 'webtransport']
            : ['webrtc']) as ClientTransportKind[]

    this.#supportedTransports = new Set(
      this.#normalizeTransportKinds(configuredKinds)
    )
    if (!this.#supportedTransports.size) this.#supportedTransports.add('webrtc')

    const configuredPreferred =
      options.transport?.preferredKind || options.transport?.kind || 'webrtc'
    this.#preferredTransportKind = this.#supportedTransports.has(
      configuredPreferred
    )
      ? configuredPreferred
      : this.#supportedTransports.has('webrtc')
        ? 'webrtc'
        : 'webtransport'

    this.#webTransportUrlTemplate = options.transport?.webtransport?.urlTemplate
    this.#discoverWebTransport = !options.transport?.kind && !options.transport?.kinds ||
      !!options.transport?.kinds?.includes('webtransport') || options.transport?.kind === 'webtransport'
    if (this.#discoverWebTransport && (typeof (globalThis as any).WebTransport === 'function' || (globalThis as any).process?.versions?.node)) {
      this.#supportedTransports.add('webtransport')
    }
    const wrtcBackend =
      options.transport?.webrtc?.backend ||
      globalThis.process?.env?.NETPEER_SWARM_WRTC_BACKEND ||
      'vandeurenglenn'
    if (wrtcBackend !== 'vandeurenglenn' && wrtcBackend !== 'koush') {
      throw new Error(`Unsupported WebRTC backend: ${wrtcBackend}`)
    }
    this.#wrtcBackend = wrtcBackend
    this.#enableCircuitFallback = options.transport?.fallback?.enabled ?? true
    if (
      typeof options.transport?.fallback?.connectTimeoutMs === 'number' &&
      options.transport.fallback.connectTimeoutMs > 0
    ) {
      this.#transportConnectTimeoutMs =
        options.transport.fallback.connectTimeoutMs
    }
    this.#fallbackTransportOrder = this.#normalizeFallbackOrder(
      options.transport?.fallback?.order
    )
    if (options?.retry)
      this.#retryOptions = { ...this.#retryOptions, ...options.retry }

    this.#circuitHandlers.set(this.#fallbackCircuitMethod, (payload, context) =>
      this.#handleFallbackCircuitPayload(payload, context)
    )
    this.#circuitHandlers.set('swarm:fallback:hello', () => ({
      peerId: this.peerId, version: this.version, encoding: 'peer-core/1', namespace: this.namespace
    }))

    this.ready = this.#testHooks?.skipInit ? Promise.resolve() : this._init()
    // Callers can await ready; avoid a detached-constructor unhandled rejection.
    void this.ready.catch(() => {})
  }

  /**
   * Safely reinitialize the client (used after system resume/sleep).
   * It closes existing connections and reconnects to configured stars.
   */
  async reinit() {
    if (this.#reinitLock) return this.#reinitLock
    this.#reinitLock = (async () => {
      const generation = this.#starGeneration
      try {
        await this.close()
        if (this.#starGeneration !== generation + 1) throw new Error('Client closed during reinitialization')
        this.#closed = false
        await this.#connectAllStars()
      } finally { this.#reinitLock = null }
    })()
    return this.#reinitLock
  }

  #isRegisteredStar(star:string,connection=this.#stars[star]) {
    return !!connection && this.#stars[star]===connection && this.#registeredStars.has(star) && connection.connectionState()==='open'
  }
  #connectedStars() { return [...this.#registeredStars].filter(star=>this.#isRegisteredStar(star)) }

  #dropStar(star:string,connection:StarConnection) {
    if(this.#stars[star]!==connection)return
    const wasRegistered=this.#registeredStars.delete(star)
    for(const {topic,handler} of this.#starListeners[star]??[])connection.pubsub.unsubscribe(topic,handler)
    delete this.#starListeners[star];delete this.#stars[star]
    this.#starPeers.delete(connection);this.#starPings.delete(connection)
    for(const [id,pending] of this.#pendingCircuitRequests)if(pending.starConnection===connection){
      clearTimeout(pending.timeout);this.#pendingCircuitRequests.delete(id);pending.reject(new Error('Star connection lost'))
    }
    connection.close()
    // Circuit peers cannot outlive their last registered relay. Drop stale
    // circuit handles and negotiations, but preserve established direct links.
    if(wasRegistered&&!this.#connectedStars().length){
      for(const id of this.#peerTransportAttempts.keys()){
        this.#clearTransportAttempt(id)
        const peer=this.#connections[id]
        if(peer&&!peer.connected)peer.destroy()
      }
      for(const [id,peer] of Object.entries(this.#connections))if(this.#peerTransportKinds.get(id)==='circuit'){
        this.#clearTransportAttempt(id);peer.destroy()
        if(this.#connections[id]===peer){delete this.#connections[id];this.#peerTransportKinds.delete(id)}
      }
    }
  }

  #scheduleStarRecovery(star:string) {
    if(this.#closed||!this.#recoverStars||!this.starsConfig.includes(star)||this.#isRegisteredStar(star)||this.#starRecoveryTimers.has(star))return
    const generation=this.#starGeneration,attempt=this.#starRecoveryAttempts.get(star)??0
    const delay=Math.min(30000,1000*Math.pow(2,Math.min(attempt,5)))+Math.floor(Math.random()*250)
    this.#starRecoveryAttempts.set(star,attempt+1)
    const timer=setTimeout(()=>{
      this.#starRecoveryTimers.delete(star)
      if(this.#closed||this.#starGeneration!==generation)return
      void this.setupStar(star).catch(()=>this.#scheduleStarRecovery(star))
    },delay)
    this.#starRecoveryTimers.set(star,timer)
  }

  #starHealth() {
    if(this.#closed)return
    for(const star of this.starsConfig){
      const connection=this.#stars[star]
      if(!this.#isRegisteredStar(star,connection)){
        if(connection&&this.#registeredStars.has(star))this.#dropStar(star,connection)
        this.#scheduleStarRecovery(star);continue
      }
      if(this.#starPings.has(connection))continue
      this.#starPings.add(connection)
      void connection.request({url:'ping'},5000).then(value=>{
        if(typeof value!=='number'||!Number.isFinite(value))throw new Error('Invalid Star heartbeat')
      }).catch(()=>{
        if(this.#stars[star]===connection){this.#dropStar(star,connection);this.#scheduleStarRecovery(star)}
      }).finally(()=>this.#starPings.delete(connection))
    }
  }

  async #connectAllStars() {
    const generation=this.#starGeneration
    const results=await Promise.allSettled(this.starsConfig.map(star=>this.setupStar(star)))
    if(this.#closed||generation!==this.#starGeneration)throw new Error('Client closed during Star registration')
    if(this.starsConfig.length&&!this.#connectedStars().length){
      const rejected=results.find(r=>r.status==='rejected') as PromiseRejectedResult|undefined
      throw new Error('No star available to connect',{cause:rejected?.reason})
    }
    this.#recoverStars=true
    if(this.starsConfig.length&&!this.#starHealthTimer)this.#starHealthTimer=setInterval(()=>this.#starHealth(),15000)
    for(const star of this.starsConfig)if(!this.#isRegisteredStar(star))this.#scheduleStarRecovery(star)
  }

  setupStar(star:string):Promise<StarConnection> {
    if(this.#closed)return Promise.reject(new Error('Client is closed'))
    if(this.#isRegisteredStar(star))return Promise.resolve(this.#stars[star])
    const existing=this.#starTasks.get(star);if(existing)return existing
    const generation=this.#starGeneration
    const task=this.#connectStar(star,generation).finally(()=>{if(this.#starTasks.get(star)===task)this.#starTasks.delete(star)})
    this.#starTasks.set(star,task);return task
  }
  async #connectStar(star:string,generation:number) {
    const {retries,factor,minTimeout,maxTimeout}=this.#retryOptions
    let lastErr:unknown
    for(let attempt=0;attempt<=retries;attempt++){
      if(this.#closed||generation!==this.#starGeneration)throw new Error('Client closed during Star registration')
      const client=new StarConnection(star)
      this.#stars[star]=client
      try{
        await client.init()
        if(this.#closed||generation!==this.#starGeneration||this.#stars[star]!==client)throw new Error('Obsolete Star connection')
        this.setupStarListeners(client,star)
        const registered=await client.request({url:'join',params:{namespace:this.namespace,peerId:this.peerId,transport:{kind:this.#preferredTransportKind,kinds:[...this.#supportedTransports]}}})
        if(!registered?.registered||namespaceKey(registered.namespace)!==namespaceKey(this.namespace))throw new Error('Star namespace registration mismatch')
        if(this.#closed||generation!==this.#starGeneration||this.#stars[star]!==client||client.connectionState()!=='open')throw new Error('Obsolete Star registration')
        this.#registeredStars.add(star);this.#starRecoveryAttempts.delete(star)
        const timer=this.#starRecoveryTimers.get(star);if(timer)clearTimeout(timer);this.#starRecoveryTimers.delete(star)
        globalThis.pubsub.publishVerbose('star:connected',star)
        return client
      }catch(error){
        this.#dropStar(star,client);client.close();lastErr=error
        if(attempt<retries&&!this.#closed&&generation===this.#starGeneration)await new Promise(r=>setTimeout(r,Math.min(maxTimeout,Math.round(minTimeout*Math.pow(factor,attempt)))))
      }
    }
    throw lastErr
  }

  async _init() {
    if (
      this.#supportedTransports.has('webrtc') &&
      !globalThis.RTCPeerConnection &&
      !(globalThis as { wrtc?: unknown }).wrtc
    ) {
      const { backend, implementation } =
        await this.#loadNodeWebrtcImplementation()
      ;(
        globalThis as {
          wrtc?: WrtcImplementation
          __swarmWrtcImpl?: WrtcBackendName
        }
      ).wrtc = implementation
      ;(
        globalThis as {
          wrtc?: WrtcImplementation
          __swarmWrtcImpl?: WrtcBackendName
        }
      ).__swarmWrtcImpl = backend
    }

    await this.#connectAllStars()
    if (globalThis.process?.versions?.node) {
      process.on('SIGINT', async () => {
        process.stdin.resume()
        await this.close()
        process.exit()
      })
    } else {
      globalThis.addEventListener('beforeunload', this.close.bind(this))
    }
  }

  async #loadNodeWebrtcImplementation(): Promise<WrtcLoadResult> {
    let wrtcModule: unknown
    if (this.#wrtcBackend === 'koush') {
      try {
        wrtcModule = await import('@koush/wrtc')
      } catch (error) {
        throw new Error(
          'The koush WebRTC backend is opt-in; install @koush/wrtc to use it',
          { cause: error }
        )
      }
    } else {
      wrtcModule = await import('@vandeurenglenn/wrtc')
    }

    const moduleCandidate = wrtcModule as { default?: unknown }
    const implementation = isWrtcImplementation(moduleCandidate.default)
      ? moduleCandidate.default
      : wrtcModule
    if (!isWrtcImplementation(implementation)) {
      const packageName =
        this.#wrtcBackend === 'koush' ? '@koush/wrtc' : '@vandeurenglenn/wrtc'
      throw new Error(`${packageName} does not match required wrtc contract`)
    }

    debug(`using ${this.#wrtcBackend} as wrtc implementation`)
    return { backend: this.#wrtcBackend, implementation }
  }

  setupStarListeners(starConnection, starId) {
    // create stable references to handlers so we can unsubscribe later
    const onPeerJoined = (id) => this.#peerJoined(id, starConnection)
    const onPeerLeft = (id) => this.#peerLeft(id, starConnection)
    const onStarJoined = this.#starJoined
    const onStarLeft = (id) => this.#starLeft(starId,starConnection,id)
    const onSignal = (message) => this.#inComingSignal(message, starConnection)
    const onCircuit = (message) =>
      this.#inComingCircuit(message, starConnection)
    const onServerData = (message) => {
      for (const handler of this.#serverDataHandlers) {
        try { void Promise.resolve(handler(message)).catch(() => {}) } catch {}
      }
    }
    const onRelayReady = (message: { protocol?: unknown; url?: unknown } | null | undefined) => {
      if (!this.#discoverWebTransport || message?.protocol !== 'swarm-relay/1' || typeof message.url !== 'string') return
      let url: URL
      try { url = new URL(message.url) } catch { return }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return
      if (this.#relayUrls.get(starConnection) === url.href) return
      this.#relayUrls.set(starConnection, url.href)
      this.#supportedTransports.add('webtransport')
      // Update capabilities on this same authenticated star connection. The
      // server sends relay metadata before its peer snapshot, so fallback can
      // resolve a real endpoint without users configuring transport URLs.
      starConnection.send({ url: 'join', params: {
        peerId: this.peerId, namespace:this.namespace,
        transport: { kind: this.#preferredTransportKind, kinds: [...this.#supportedTransports] }
      } })
    }

    starConnection.pubsub.subscribe('peer:joined', onPeerJoined)
    starConnection.pubsub.subscribe('peer:left', onPeerLeft)
    starConnection.pubsub.subscribe('star:joined', onStarJoined)
    starConnection.pubsub.subscribe('star:left', onStarLeft)
    starConnection.pubsub.subscribe('signal', onSignal)
    starConnection.pubsub.subscribe('circuit', onCircuit)
    starConnection.pubsub.subscribe('server:data', onServerData)
    starConnection.pubsub.subscribe('relay:ready', onRelayReady)

    this.#starListeners[starId] = [
      { topic: 'peer:joined', handler: onPeerJoined },
      { topic: 'peer:left', handler: onPeerLeft },
      { topic: 'star:joined', handler: onStarJoined },
      { topic: 'star:left', handler: onStarLeft },
      { topic: 'signal', handler: onSignal },
      { topic: 'circuit', handler: onCircuit },
      { topic: 'server:data', handler: onServerData },
      { topic: 'relay:ready', handler: onRelayReady }
    ]
  }

  #starJoined = (id) => { debug(`star ${id} joined`) }
  #starLeft = (star:string,connection:StarConnection,id:string) => {
    // Only the actual socket's loss counts; remote Star notifications cannot
    // evict a live registration and stale callbacks cannot close its successor.
    if(id!==star||this.#stars[star]!==connection||connection.connectionState()==='open')return
    this.#dropStar(star,connection);this.#scheduleStarRecovery(star)
  }
  #peerLeft = (peer,star) => {
    const id=peer.peerId||peer
    this.#starPeers.get(star)?.delete(id)
    const connection=this.#connections[id]
    if(!connection)return
    // Explicit peer departure differs from losing our Star connection.
    // Preserve the session while another live Star still lists the peer.
    // Otherwise retire even a seemingly connected direct handle: an abrupt
    // process exit may leave WebRTC marked connected until ICE times out,
    // blocking authentication when the same PQ identity registers again.
    // #dropStar handles discovery outages separately and preserves direct links.
    if(this.#connectedStars().some(url=>this.#starPeers.get(this.#stars[url])?.has(id)))return
    this.#clearTransportAttempt(id);connection.destroy()
    if(this.#connections[id]===connection){delete this.#connections[id];this.#peerTransportKinds.delete(id)}
  }

  #normalizeTransportKinds(kinds: unknown): ClientTransportKind[] {
    if (!Array.isArray(kinds)) return []
    const normalized = new Set<ClientTransportKind>()
    for (const kind of kinds) {
      if (kind === 'webrtc' || kind === 'webtransport') normalized.add(kind)
    }
    return [...normalized]
  }

  #normalizeFallbackOrder(kinds: unknown): ConnectionTransportKind[] {
    if (!Array.isArray(kinds)) return []
    const normalized = new Set<ConnectionTransportKind>()
    for (const kind of kinds) {
      if (kind === 'webrtc' || kind === 'webtransport' || kind === 'circuit') {
        normalized.add(kind)
      }
    }
    return [...normalized]
  }

  #supportsTransport(kind: ClientTransportKind): boolean {
    return this.#supportedTransports.has(kind)
  }

  #getRemoteTransportKinds(
    transport: TransportMeta | undefined
  ): ClientTransportKind[] {
    const fromKinds = this.#normalizeTransportKinds(transport?.kinds)
    if (fromKinds.length) return fromKinds
    if (transport?.kind === 'webrtc' || transport?.kind === 'webtransport') {
      return [transport.kind]
    }
    return ['webrtc']
  }

  #selectTransportForPeer(
    peerId: string,
    transport?: TransportMeta
  ): ClientTransportKind | null {
    const remoteKinds = this.#getRemoteTransportKinds(transport)
    const commonKinds = remoteKinds.filter((kind) =>
      this.#supportsTransport(kind)
    )
    if (!commonKinds.length) {
      debug(
        `peer ${peerId} has no compatible transport with local capabilities`
      )
      return null
    }

    if (transport?.kind && commonKinds.includes(transport.kind)) {
      return transport.kind
    }
    if (commonKinds.includes(this.#preferredTransportKind)) {
      return this.#preferredTransportKind
    }
    if (commonKinds.includes('webrtc')) return 'webrtc'
    return 'webtransport'
  }

  #buildTransportOrder(
    peerId: string,
    transport?: TransportMeta
  ): ConnectionTransportKind[] {
    const remoteKinds = this.#getRemoteTransportKinds(transport)
    const commonKinds = remoteKinds.filter((kind) =>
      this.#supportsTransport(kind)
    )

    if (!commonKinds.length) {
      if (this.#enableCircuitFallback) {
        debug(`peer ${peerId} has no direct transport overlap, using circuit`)
        return ['circuit']
      }
      return []
    }

    const order: ConnectionTransportKind[] = []
    if (transport?.kind && commonKinds.includes(transport.kind)) {
      order.push(transport.kind)
    }
    if (
      commonKinds.includes(this.#preferredTransportKind) &&
      !order.includes(this.#preferredTransportKind)
    ) {
      order.push(this.#preferredTransportKind)
    }

    for (const kind of this.#fallbackTransportOrder) {
      if (
        kind !== 'circuit' &&
        commonKinds.includes(kind) &&
        !order.includes(kind)
      ) {
        order.push(kind)
      }
    }

    if (commonKinds.includes('webrtc') && !order.includes('webrtc')) {
      order.push('webrtc')
    }
    if (
      commonKinds.includes('webtransport') &&
      !order.includes('webtransport')
    ) {
      order.push('webtransport')
    }
    if (this.#enableCircuitFallback && !order.includes('circuit')) {
      order.push('circuit')
    }

    debug(`peer ${peerId} transport order: ${order.join(' -> ')}`)
    return order
  }

  #clearTransportAttempt(peerId: string) {
    const attempt = this.#peerTransportAttempts.get(peerId)
    if (attempt?.timeout) clearTimeout(attempt.timeout)
    this.#peerTransportAttempts.delete(peerId)
  }

  #emitTransportEvent(event: TransportAttemptEvent) {
    this.#testHooks?.onTransportEvent?.(event)
  }

  #advanceTransportAttempt(peerId: string) {
    const attempt = this.#peerTransportAttempts.get(peerId)
    if (!attempt) return
    const previousIndex = attempt.index
    const previousTransport = attempt.order[previousIndex]
    if (attempt.timeout) clearTimeout(attempt.timeout)
    this.#emitTransportEvent({
      type: 'attempt-advanced',
      peerId,
      transport: previousTransport,
      attemptIndex: previousIndex,
      order: [...attempt.order]
    })
    attempt.index += 1
    this.#attemptPeerTransport(peerId)
  }

  #startPeerTransportAttempt(
    peerId: string,
    star: string,
    version: string,
    initiator: boolean,
    transport?: TransportMeta
  ) {
    if (this.#connections[peerId]) return
    if (this.#peerTransportAttempts.has(peerId)) return

    const order = this.#buildTransportOrder(peerId, transport)
    if (!order.length) {
      debug(`peer ${peerId} has no available transport to attempt`)
      return
    }

    this.#peerTransportAttempts.set(peerId, {
      order,
      index: 0,
      star,
      version,
      initiator
    })

    this.#attemptPeerTransport(peerId)
  }

  #attemptPeerTransport(peerId: string) {
    const attempt = this.#peerTransportAttempts.get(peerId)
    if (!attempt) return
    if (attempt.index >= attempt.order.length) {
      const exhaustedTransport =
        attempt.order[attempt.order.length - 1] ?? 'circuit'
      this.#emitTransportEvent({
        type: 'attempts-exhausted',
        peerId,
        transport: exhaustedTransport,
        attemptIndex: attempt.index,
        order: [...attempt.order]
      })
      debug(`peer ${peerId} transport attempts exhausted`)
      this.#clearTransportAttempt(peerId)
      return
    }

    if (this.#connections[peerId]) return

    const transportKind = attempt.order[attempt.index]
    this.#emitTransportEvent({
      type: 'attempt-started',
      peerId,
      transport: transportKind,
      attemptIndex: attempt.index,
      order: [...attempt.order]
    })
    let peer: PeerConnectionLike | null = null

    if (transportKind === 'webrtc') {
      peer = this.#createRTCPeerConnection(
        peerId,
        attempt.star,
        attempt.version,
        attempt.initiator
      )
    } else if (transportKind === 'webtransport') {
      const url = this.#resolveWebTransportUrl(peerId, attempt.star)
      if (!url) {
        this.#advanceTransportAttempt(peerId)
        return
      }
      peer = this.#createWebTransportConnection(peerId, url, attempt.version, attempt.star)
    } else {
      peer = this.#createCircuitConnection(peerId, attempt.version)
    }

    if (!peer) {
      this.#advanceTransportAttempt(peerId)
      return
    }

    attempt.timeout = setTimeout(() => {
      const current = this.#connections[peerId]
      if (!current || current.connected) return
      this.#emitTransportEvent({
        type: 'attempt-timeout',
        peerId,
        transport: transportKind,
        attemptIndex: attempt.index,
        order: [...attempt.order]
      })
      debug(`peer ${peerId} ${transportKind} connect timeout`)
      current.destroy()
    }, this.#transportConnectTimeoutMs)
  }

  #decodeCircuitFallbackPayload(payload: unknown): {
    id: string
    data: Uint8Array
  } | null {
    if (!payload || typeof payload !== 'object') return null
    const candidate = payload as CircuitFallbackPayload
    if (!(candidate.data instanceof Uint8Array)) return null
    const id =
      typeof candidate.id === 'string' && candidate.id.length
        ? candidate.id
        : this.#createCircuitId()
    return {
      id,
      data: candidate.data
    }
  }

  async #handleFallbackCircuitPayload(
    payload: unknown,
    context: { from: string; method: string; id: string }
  ) {
    const decoded = this.#decodeCircuitFallbackPayload(payload)
    if (!decoded) {
      throw new Error('invalid circuit fallback payload')
    }

    let peer = this.#connections[context.from]
    if (!peer) {
      peer = this.#createCircuitConnection(context.from, this.version)
    }
    if (!peer) throw new Error('circuit peer unavailable')
    if (!peer.connected) {
      const waitingPeer = peer
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer)
          waitingPeer.off('connect', onConnect)
          waitingPeer.off('close', onClose)
          error ? reject(error) : resolve()
        }
        const onConnect = () => finish()
        const onClose = () => finish(new Error('circuit peer closed during handshake'))
        const timer = setTimeout(() => finish(new Error('circuit handshake timed out')), this.#transportConnectTimeoutMs)
        waitingPeer.on('connect', onConnect)
        waitingPeer.on('close', onClose)
      })
    }
    this.#peerData(peer, decoded.data)
    return { ok: true }
  }

  #createCircuitId(): string {
    const randomUUID = globalThis.crypto?.randomUUID
    if (typeof randomUUID === 'function') {
      return randomUUID.call(globalThis.crypto)
    }
    return `circuit-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }

  #pickStarConnection(peerId?:string) {
    const entries=this.#connectedStars().map(star=>this.#stars[star])
    return (peerId&&entries.find(client=>this.#starPeers.get(client)?.has(peerId)))||entries[0]
  }

  #sendCircuit(starConnection, payload: CircuitRequestPayload) {
    starConnection.send({
      url: 'circuit',
      params: payload
    })
  }

  onCircuit(method: string, handler: CircuitHandler) {
    if (this.#security) throw new Error('Unprotected circuit handlers are forbidden with required PQ sessions')
    this.#circuitHandlers.set(method, handler)
  }

  offCircuit(method: string) {
    this.#circuitHandlers.delete(method)
  }

  onServerData(handler: (data: unknown) => void) {
    if (this.#security) throw new Error('Unprotected Star data is forbidden with required PQ sessions')
    this.#serverDataHandlers.add(handler)
  }

  offServerData(handler: (data: unknown) => void) {
    this.#serverDataHandlers.delete(handler)
  }

  circuitRequest(
    peerId: string,
    method: string,
    data?: unknown,
    timeoutMs = this.#circuitRequestTimeoutMs
  ): Promise<unknown> {
    if (this.#security && method !== this.#fallbackCircuitMethod && method !== 'swarm:fallback:hello')
      return Promise.reject(new Error('Unprotected circuit requests are forbidden with required PQ sessions'))
    const starConnection = this.#pickStarConnection(peerId)
    if (!starConnection) {
      return Promise.reject(
        new Error('no connected star available for circuit request')
      )
    }

    const id = this.#createCircuitId()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pendingCircuitRequests.delete(id)
        reject(new Error(`circuit request for ${id} timed out`))
      }, timeoutMs)

      this.#pendingCircuitRequests.set(id, { resolve, reject, timeout, peerId, starConnection })

      try { this.#sendCircuit(starConnection, {
        to: peerId,
        from: this.peerId,
        id,
        phase: 'request',
        method,
        data
      }) } catch (error) {
        clearTimeout(timeout)
        this.#pendingCircuitRequests.delete(id)
        reject(error)
      }
    })
  }

  #inComingCircuit = async (
    { from, to, id, phase, method, data, error },
    starConnection
  ) => {
    if (to !== this.peerId) return

    if (phase === 'response') {
      const pending = this.#pendingCircuitRequests.get(id)
      if (!pending) return
      if (pending.starConnection !== starConnection) return
      if (from !== pending.peerId && !(from === 'server' && error)) return
      clearTimeout(pending.timeout)
      this.#pendingCircuitRequests.delete(id)

      if (error) {
        pending.reject(new Error(String(error)))
        return
      }
      pending.resolve(data)
      return
    }

    if (phase !== 'request') return
    if (typeof method !== 'string' || !method.length) return
    if (this.#security && method !== this.#fallbackCircuitMethod && method !== 'swarm:fallback:hello') return

    const handler = this.#circuitHandlers.get(method)
    if (!handler) {
      this.#sendCircuit(starConnection, {
        to: from,
        from: this.peerId,
        id,
        phase: 'response',
        error: `no circuit handler registered for method ${method}`
      })
      return
    }

    try {
      const response = await handler(data, {
        from,
        method,
        id
      })

      this.#sendCircuit(starConnection, {
        to: from,
        from: this.peerId,
        id,
        phase: 'response',
        data: response
      })
    } catch (handlerError) {
      this.#sendCircuit(starConnection, {
        to: from,
        from: this.peerId,
        id,
        phase: 'response',
        error:
          handlerError instanceof Error
            ? handlerError.message
            : String(handlerError)
      })
    }
  }

  connect(peerId, star, initiator = true) {
    if (this.#connections[peerId]) {
      debug(`peer ${peerId} already connected`)
      return
    }
    if (
      !this.#testHooks?.allowConnectWithoutStar &&
      this.#stars[star]?.connectionState() !== 'open'
    ) {
      console.warn(
        `Star ${star} is not connected, cannot reconnect to peer ${peerId}`
      )
      return
    }

    this.#startPeerTransportAttempt(peerId, star, this.version, initiator, {
      kind: this.#preferredTransportKind,
      kinds: [...this.#supportedTransports]
    })
  }

  reconnect(peerId, star, initiator = false) {
    if (this.#security) {
      const previous = this.#connections[peerId]
      if (previous) { this.#sessions.get(previous)?.destroy(); this.#secureFrames.get(previous)?.destroy(); previous.destroy() }
    }
    delete this.#connections[peerId]
    debug(`reconnecting to peer ${peerId}`)
    return this.connect(peerId, star, initiator)
  }

  connectWebTransport(peerId: string, url: string) {
    this.#createWebTransportConnection(peerId, url, this.version)
  }

  #resolveWebTransportUrl(peerId: string, starConnection?: object): string | null {
    const urlTemplate = this.#webTransportUrlTemplate || (starConnection && this.#relayUrls.get(starConnection))
    if (!urlTemplate) {
      return null
    }
    return urlTemplate
      .replace('{peerId}', encodeURIComponent(peerId))
      .replace('{selfId}', encodeURIComponent(this.peerId))
  }

  #createWebTransportConnection(peerId: string, url: string, version: string, starConnection?: StarConnection) {
    if (this.#connections[peerId]) {
      debug(`peer ${peerId} already connected`)
      return null
    }

    const testPeer = this.#testHooks?.createPeer?.({
      kind: 'webtransport',
      peerId,
      version,
      initiator: true,
      url
    })
    if (testPeer) {
      testPeer.on('connect', () => this.#peerConnect(testPeer))
      testPeer.on('close', () => this.#peerClose(testPeer))
      testPeer.on('data', (data) => this.#peerData(testPeer, data))
      testPeer.on('error', (error) => this.#peerError(testPeer, error))
      this.#connections[peerId] = this.#securePeer(testPeer)
      this.#peerTransportKinds.set(peerId, 'webtransport')
      return testPeer
    }

    const peer = new WebTransportPeer({
      from: this.peerId,
      to: peerId,
      version,
      url,
      scope: 'v3:' + namespaceKey(this.namespace),
      compressionThreshold: this.#security ? 0 : undefined,
      getTicket: async () => {
        const star = starConnection || this.#pickStarConnection()
        if (!star) throw new Error('no connected star available for WebTransport ticket')
        let timer: ReturnType<typeof setTimeout>
        try {
          const response = await Promise.race([
            star.request({ url: 'webtransport-ticket', params: { from: this.peerId, to: peerId } }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('WebTransport ticket request timed out')), this.#transportConnectTimeoutMs)
            })
          ]) as { ticket?: string }
          if (typeof response?.ticket !== 'string') throw new Error('star did not authorize WebTransport relay')
          return response.ticket
        } finally { clearTimeout(timer!) }
      }
    })

    peer.on('connect', () => this.#peerConnect(peer))
    peer.on('close', () => this.#peerClose(peer))
    peer.on('data', (data) => this.#peerData(peer, data))
    peer.on('error', (error) => this.#peerError(peer, error))

    this.#connections[peerId] = this.#securePeer(peer)
    this.#peerTransportKinds.set(peerId, 'webtransport')
    return peer
  }

  #createCircuitConnection(peerId: string, version: string) {
    if (this.#connections[peerId]) {
      debug(`peer ${peerId} already connected`)
      return null
    }

    const testPeer = this.#testHooks?.createPeer?.({
      kind: 'circuit',
      peerId,
      version,
      initiator: true
    })
    if (testPeer) {
      testPeer.on('connect', () => this.#peerConnect(testPeer))
      testPeer.on('close', () => this.#peerClose(testPeer))
      testPeer.on('data', (data) => this.#peerData(testPeer, data))
      testPeer.on('error', (error) => this.#peerError(testPeer, error))
      this.#connections[peerId] = this.#securePeer(testPeer)
      this.#peerTransportKinds.set(peerId, 'circuit')
      return testPeer
    }

    const peer = new CircuitPeer({
      from: this.peerId,
      to: peerId,
      version,
      handshake: async () => {
        const response = await this.circuitRequest(
          peerId, 'swarm:fallback:hello', undefined, this.#transportConnectTimeoutMs
        ) as { peerId?: string; version?: string; encoding?: string; namespace?: unknown }
        if (response?.peerId !== peerId || String(response?.version) !== String(version) || response.encoding !== 'peer-core/1' || namespaceKey(response.namespace) !== namespaceKey(this.namespace)) {
          throw new Error('invalid circuit handshake response')
        }
      },
      compressionThreshold: this.#security ? 0 : undefined,
      sendViaCircuit: (payload) =>
        this.circuitRequest(peerId, this.#fallbackCircuitMethod, payload)
    })

    peer.on('connect', () => this.#peerConnect(peer))
    peer.on('close', () => this.#peerClose(peer))
    peer.on('error', (error) => this.#peerError(peer, error))

    this.#connections[peerId] = this.#securePeer(peer)
    this.#peerTransportKinds.set(peerId, 'circuit')
    return peer
  }

  #createRTCPeerConnection = (peerId, star, version, initiator = false) => {
    const testPeer = this.#testHooks?.createPeer?.({
      kind: 'webrtc',
      peerId,
      version,
      initiator,
      star
    })
    if (testPeer) {
      testPeer.on('connect', () => this.#peerConnect(testPeer))
      testPeer.on('close', () => this.#peerClose(testPeer))
      testPeer.on('data', (data) => this.#peerData(testPeer, data))
      testPeer.on('error', (error) => this.#peerError(testPeer, error))
      this.#connections[peerId] = this.#securePeer(testPeer)
      this.#peerTransportKinds.set(peerId, 'webrtc')
      return testPeer
    }

    const peer = new WebRTCPeer({
      initiator: initiator,
      from: this.peerId,
      to: peerId,
      version,
      compressionThreshold: this.#security ? 0 : undefined
    })

    peer.on('signal', (signal) =>
      this.#peerSignal(peer, signal, star, this.version)
    )

    peer.on('connect', () => this.#peerConnect(peer))
    peer.on('close', () => this.#peerClose(peer))
    peer.on('data', (data) => this.#peerData(peer, data))
    peer.on('error', (error) => this.#peerError(peer, error))

    this.#connections[peerId] = this.#securePeer(peer)
    this.#peerTransportKinds.set(peerId, 'webrtc')
    return peer
  }

  #peerJoined = async (announcement, star) => {
    try { if (namespaceKey(announcement?.namespace) !== namespaceKey(this.namespace) || announcement?.version !== this.version) return }
    catch { return }
    const normalized = normalizePeerAnnouncement(announcement)
    if (!normalized) {
      debug('ignored malformed peer announcement')
      return
    }
    const { peerId, transport } = normalized
    const version = normalized.version
    if (this.peerId === peerId) return
    if(!this.#starPeers.has(star))this.#starPeers.set(star,new Set())
    this.#starPeers.get(star)!.add(peerId)

    // Stars can announce the same peer more than once while its transport is
    // still negotiating. Keep that connection/attempt alive; destroying it
    // here makes simultaneous joins continually reset each other.
    // Both sides receive the discovery event. Elect exactly one offerer so
    // simultaneous joins do not create competing channels/SDP negotiations.
    const initiator = String(this.peerId) < String(peerId)
    this.#startPeerTransportAttempt(peerId, star, version, initiator, transport)

    debug(`peer ${peerId} joined`)
  }

  #inComingSignal = async ({ from, signal, channelName, version }, star) => {
    if (!this.#supportsTransport('webrtc')) {
      debug(
        `ignoring webrtc signal for ${from} because local client does not support webrtc`
      )
      return
    }

    if (version !== this.version) {
      console.warn(
        `${from} joined using the wrong version.\nexpected: ${this.version} but got:${version}`
      )
      return
    }
    if (from === this.peerId) {
      console.warn(`${from} tried to connect to itself.`)
      return
    }
    let peer = this.#connections[from]
    if (peer && String(peer.channelName).startsWith('webtransport:')) {
      if (peer.connected) {
        debug(
          `ignoring webrtc signal for ${from} because peer uses webtransport`
        )
        return
      }

      peer.destroy()
      delete this.#connections[from]
      this.#clearTransportAttempt(from)
      peer = undefined
    }
    if (!peer) {
      this.#clearTransportAttempt(from)
      this.#createRTCPeerConnection(from, star, version)
      peer = this.#connections[from]
    }

    if (peer.connected) {
      debug(`peer ${from} already connected`)
      return
    }

    // peer.channels[channelName]

    if (String(peer.channelName) !== String(channelName)) {
      console.warn(
        `channelNames don't match: got ${peer.channelName}, expected: ${channelName}.`
      )

      peer.destroy()
      delete this.#connections[from]
      this.#clearTransportAttempt(from)
      this.#createRTCPeerConnection(from, star, version, false)
      peer = this.#connections[from]
      if (!peer) return
    }

    peer.signal(signal)
  }

  #peerSignal = (peer, signal, star, version) => {
    const client = (typeof star==='string'&&this.#isRegisteredStar(star)?this.#stars[star]:star instanceof StarConnection&&this.#isRegisteredStar(star.url,star)?star:undefined)||this.#pickStarConnection(peer.peerId)
    if(!client)return
    client.send({
      url: 'signal',
      params: {
        from: this.peerId,
        to: peer.peerId,
        channelName: peer.channelName,
        version,
        signal,
        initiator: peer.initiator
      }
    })
  }

  #peerClose = (peer: PeerConnectionLike) => {
    for (const request of this.#requests.get(peer)?.values() ?? []) request.reject(new Error('Peer closed'))
    this.#requests.delete(peer)
    this.#secureFrames.get(peer)?.destroy()
    this.#sessions.get(peer)?.destroy()
    // A failed transport can finish closing after fallback has already placed a
    // replacement in the connection map. Never let that stale close delete or
    // advance the replacement's active attempt.
    if (this.#connections[peer.peerId] !== peer) {
      debug(`ignored stale close for ${peer.peerId}`)
      return
    }

    const wasConnected = peer.connected
    this.#peerTransportKinds.delete(peer.peerId)
    delete this.#connections[peer.peerId]

    if (!wasConnected && this.#peerTransportAttempts.has(peer.peerId)) {
      this.#advanceTransportAttempt(peer.peerId)
    }

    debug(`closed ${peer.peerId}'s connection`)
  }

  #peerConnect = async (peer) => {
    const session = this.#sessions.get(peer)
    if (session) {
      try { await session.start() } catch { peer.destroy(); return }
      if (this.#connections[peer.peerId] !== peer) return
      if (this.#announcedSecurePeers.has(peer)) return
      this.#announcedSecurePeers.add(peer)
    }
    const attempt = this.#peerTransportAttempts.get(peer.peerId)
    const transport =
      this.#peerTransportKinds.get(peer.peerId) ||
      attempt?.order[attempt.index] ||
      'webrtc'
    this.#emitTransportEvent({
      type: 'connected',
      peerId: peer.peerId,
      transport,
      attemptIndex: attempt?.index ?? 0,
      order: attempt ? [...attempt.order] : [transport]
    })
    this.#clearTransportAttempt(peer.peerId)
    debug(`${peer.peerId} connected`)
    globalThis.pubsub.publishVerbose(this.#connectEvent, peer.peerId)
  }

  #noticeMessage = (message, id, from, peer) => {
    const session = this.#sessions.get(peer)
    if (session) {
      session.receive(message, id, plain => this.#dispatchMessage(plain, id, from, peer))
      return
    }
    this.#dispatchMessage(message, id, from, peer)
  }

  #securePeer(peer: PeerConnectionLike) {
    const send = peer.send.bind(peer)
    const pending = new Map<string, { resolve(data: Uint8Array): void; reject(error: unknown): void }>()
    this.#requests.set(peer, pending)
    if (this.#security) {
      try {
        const session = new RequiredSession(this.#security, this.peerId, peer.peerId, this.namespace,
          (frame, id) => send(frame, id), error => { this.#peerError(peer, error); peer.destroy() })
        this.#sessions.set(peer, session)
        this.#secureFrames.set(peer, new SessionFrames(error => { this.#peerError(peer, error); peer.destroy() }))
        peer.send = (data, id = crypto.randomUUID()) => {
          const write = session.send(data, id, frame => send(frame, id))
          void write.catch(error => this.#peerError(peer, error))
          return write
        }
      } catch (error) {
        peer.destroy()
        throw error
      }
    }
    // Never use the process event bus as a response mailbox. Only a response
    // delivered on this same connection can settle its outstanding request.
    peer.request = (data, id = crypto.randomUUID()) => new Promise<Uint8Array>((resolve, reject) => {
      if (!peer.connected || this.#connections[peer.peerId] !== peer) return reject(new Error('Peer closed'))
      if (pending.has(id) || pending.size >= 256) return reject(new Error('Duplicate or excessive peer requests'))
      const timer = setTimeout(() => entry.reject(new Error('Peer request timed out')), 30_000)
      const finish = () => { clearTimeout(timer); if (pending.get(id) === entry) pending.delete(id) }
      const entry = {
        resolve(bytes: Uint8Array) { finish(); resolve(bytes) },
        reject(error: unknown) { finish(); reject(error) }
      }
      pending.set(id, entry)
      try { void Promise.resolve(peer.send(data, id)).catch(entry.reject) }
      catch (error) { entry.reject(error) }
    })
    return peer
  }

  #dispatchMessage = (message, id, from, peer) => {
    const dataOut =
      message instanceof Uint8Array
        ? message
        : new Uint8Array(Object.values(message))
    if (this.#connections[peer.peerId] !== peer) return
    const response = this.#requests.get(peer)?.get(id)
    if (response) response.resolve(dataOut)
    else globalThis.pubsub.publish('peer:data', { data: dataOut, id, from, peer })
  }

  #peerData = (peer, data) => {
    if (this.#security) {
      if (this.#connections[peer.peerId] !== peer) return
      try {
        const complete = this.#secureFrames.get(peer)?.receive(data)
        if (complete) this.#noticeMessage(complete.data, complete.id, peer.peerId, peer)
      } catch (error) { this.#peerError(peer, error); peer.destroy() }
      return
    }
    const tryJson = () => {
      const parsed = JSON.parse(new TextDecoder().decode(data))
      const { id, size, chunk, index, count } = parsed
      const chunkLength = chunk ? Object.values(chunk).length : size
      return {
        id,
        size: Number(size),
        index: Number(index ?? 0),
        count: Number(count ?? 1),
        chunk: new Uint8Array(Object.values(chunk)),
        flags: 0,
        crc: 0
      }
    }

    const decodeBinary = () => {
      let u8: Uint8Array
      if (typeof data === 'string') {
        // should not happen when sending binary, fallback to JSON
        return tryJson()
      } else if (data instanceof ArrayBuffer) {
        u8 = new Uint8Array(data)
      } else if (ArrayBuffer.isView(data)) {
        const view = data as ArrayBufferView & {
          byteOffset?: number
          byteLength?: number
        }
        const byteOffset = (view as any).byteOffset || 0
        const byteLength = (view as any).byteLength || (data as any).length
        u8 = new Uint8Array((view as any).buffer, byteOffset, byteLength)
      } else if (data?.buffer) {
        u8 = new Uint8Array(data.buffer)
      } else {
        // last resort: attempt JSON
        return tryJson()
      }

      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
      let offset = 0
      const version = dv.getUint8(offset)
      offset += 1
      const flags = dv.getUint8(offset)
      offset += 1
      const size = dv.getUint32(offset, true)
      offset += 4
      const index = dv.getUint32(offset, true)
      offset += 4
      const count = dv.getUint32(offset, true)
      offset += 4
      const expectedCrc = dv.getUint32(offset, true)
      offset += 4
      const idLen = dv.getUint16(offset, true)
      offset += 2
      const idBytes = u8.subarray(offset, offset + idLen)
      offset += idLen
      const id = new TextDecoder().decode(idBytes)
      const chunk = u8.subarray(offset)

      return { id, size, index, count, chunk, flags, crc: expectedCrc }
    }

    const frame = decodeBinary()
    peer.bw.down += frame.chunk.length

    // Single frame path: if compressed, inflate before publish
    if (frame.count === 1) {
      let payload = frame.chunk
      const compressed = Boolean(frame.flags & (1 << 1))
      if (compressed) {
        const actualCrc = crc32(payload)
        if (actualCrc !== frame.crc) {
          console.warn(`CRC mismatch: expected ${frame.crc}, got ${actualCrc}`)
        }
        try {
          payload = inflate(payload)
        } catch (e) {
          console.warn('inflate failed, passing compressed payload')
        }
      }
      this.#noticeMessage(payload, frame.id, peer.peerId, peer)
      return
    }

    // Chunked message handling with indexed reassembly
    let messages = this.#messagesToHandle.get(peer)
    if (!messages) this.#messagesToHandle.set(peer, messages = new Map())
    if (!messages.has(frame.id)) messages.set(frame.id, {
      chunks: new Array(frame.count), receivedBytes: 0,
      expectedSize: Number(frame.size), expectedCount: Number(frame.count)
    })
    const state = messages.get(frame.id)!
    // Verify CRC for this chunk
    const actualCrc = crc32(frame.chunk)
    if (actualCrc !== frame.crc) {
      console.warn(
        `Chunk CRC mismatch for ${frame.id}[${frame.index}]: expected ${frame.crc}, got ${actualCrc}`
      )
    }
    state.chunks[frame.index] = frame.chunk
    state.receivedBytes += frame.chunk.length

    // If all chunks present and total size matches, reassemble
    const allPresent = state.chunks.every((c) => c instanceof Uint8Array)
    if (allPresent && state.receivedBytes === state.expectedSize) {
      const result = new Uint8Array(state.expectedSize)
      let offset2 = 0
      for (const c of state.chunks) {
        result.set(c, offset2)
        offset2 += c.length
      }
      let payload = result
      const compressed = Boolean(frame.flags & (1 << 1))
      if (compressed) {
        try {
          payload = inflate(result)
        } catch (e) {
          console.warn('inflate failed, passing compressed payload')
        }
      }
      this.#noticeMessage(payload, frame.id, peer.peerId, peer)
      messages.delete(frame.id)
    }
  }

  #peerError = (peer: PeerConnectionLike, error: unknown) => {
    const message =
      error instanceof Error ? error.message : `unknown error: ${String(error)}`
    const attempt = this.#peerTransportAttempts.get(peer.peerId)
    const transport =
      this.#peerTransportKinds.get(peer.peerId) ||
      attempt?.order[attempt.index] ||
      'webrtc'
    this.#emitTransportEvent({
      type: 'attempt-error',
      peerId: peer.peerId,
      transport,
      attemptIndex: attempt?.index ?? 0,
      order: attempt ? [...attempt.order] : [transport],
      reason: message
    })
    console.warn(`Connection error: ${message}`)
    peer.destroy()
  }

  async close() {
    this.#closed=true;this.#recoverStars=false;this.#starGeneration++
    if(this.#starHealthTimer)clearInterval(this.#starHealthTimer)
    this.#starHealthTimer=undefined
    for(const timer of this.#starRecoveryTimers.values())clearTimeout(timer)
    this.#starRecoveryTimers.clear();this.#starRecoveryAttempts.clear();this.#starTasks.clear()
    for(const pending of this.#pendingCircuitRequests.values()){clearTimeout(pending.timeout);pending.reject(new Error('client closed'))}
    this.#pendingCircuitRequests.clear()
    for(const peerId of this.#peerTransportAttempts.keys())this.#clearTransportAttempt(peerId)
    const closures:Promise<unknown>[]=[]
    for(const [id,peer] of Object.entries(this.#connections)){
      try{closures.push(Promise.resolve(peer.destroy()))}catch{}
      if(this.#connections[id]===peer)delete this.#connections[id]
      this.#peerTransportKinds.delete(id)
    }
    for(const [star,connection] of Object.entries(this.#stars)){
      if(this.#isRegisteredStar(star,connection))try{connection.send({url:'leave',params:this.peerId})}catch{}
      this.#dropStar(star,connection);closures.push(connection.close())
    }
    this.#registeredStars.clear();this.#starPings.clear()
    return Promise.allSettled(closures)
  }
}
