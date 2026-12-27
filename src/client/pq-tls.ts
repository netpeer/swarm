/** Explicit private native PQ TLS transport. Existing Star transports are never loaded or used. */
import { createHash, createPrivateKey, createPublicKey, randomUUID, X509Certificate, constants } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { connect, createServer, type TLSSocket, type Server } from 'node:tls'
import PubSub from '@vandeurenglenn/little-pubsub'
import type { PqDiscoveryDirectory } from './pq-discovery.js'
import { assertNetworkOptions, namespaceKey, normalizeNamespace, type Namespace } from '../namespace.js'

export const PQ_TLS_PROFILE = Object.freeze({
  minVersion:'TLSv1.3' as const, maxVersion:'TLSv1.3' as const,
  ecdhCurve:'SecP384r1MLKEM1024', // RFC 10024: a single hybrid group, no classical fallback
  sigalgs:'mldsa87', ciphers:'TLS_AES_256_GCM_SHA384', rejectUnauthorized:true,
  secureOptions: constants.SSL_OP_NO_TICKET // no session ticket/resumption dependency for pinning
})
export const PQ_TLS_SECURITY = Object.freeze({ postQuantum:true, profile:'native-pinned-pq-tls-v1', scope:'private-loopback' })
const PQ_LEASE_SECURITY=Object.freeze({...PQ_TLS_SECURITY,leaseAdmission:'trusted-directory-v1'})
const MAX_PEERS = 32
const MAX_FRAME = 8 * 1024 * 1024
const MAX_BUFFERED = 16 * 1024 * 1024
const MAX_PENDING = 64
const MAX_ID = 200
const HANDSHAKE_TIMEOUT = 5000
const LEASE_CHECK_TIMEOUT = 2000
const LEASE_IDLE_CHECK = 500
const REQUEST_TIMEOUT = 30_000
const MESSAGE = 0, REQUEST = 1, RESPONSE = 2
const peerIdPattern = /^[A-Za-z0-9._:-]{1,128}$/
const idPattern = /^[A-Za-z0-9._:-]{1,200}$/
const requestPattern = /^rq-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const reserved = new Set(['__proto__','constructor','prototype','server'])

type Certificate = string | Uint8Array
export type PqTlsPeerConfig = {peerId:string; host:string; port:number; servername:string; certificate:Certificate}
export type PqTlsTransportConfig = {
  kind:'pq-tls'
  pqTls:{identity:{certificate:Certificate; key:Certificate}; listen:{host:string;port:number}; peers:PqTlsPeerConfig[]; requestTimeoutMs?:number}
}
export type PqTlsOptions = Namespace & {peerId:string; stars:[]; transport:PqTlsTransportConfig; connectEvent?:string}

type Peer = {peerId:string; host:string; port:number; servername:string; cert:string; pin:Buffer; alpn:string}
type Incoming = (message:{data:Uint8Array;id:string;from:string;peer:PqTlsPeer})=>void
type Pending = {resolve:(value:Uint8Array)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}

const ownKeys = (value:unknown, allowed:string[]) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key=>!allowed.includes(key)))
    throw new Error('Invalid pinned PQ TLS configuration')
}
const assertId = (id:unknown) => {
  if (typeof id !== 'string' || !peerIdPattern.test(id) || reserved.has(id)) throw new Error('Invalid pinned peer ID')
}
const endpoint = (host:unknown, port:unknown) => {
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('PQ TLS experiment accepts only explicit loopback IPs')
  if (!Number.isSafeInteger(port) || Number(port)<1 || Number(port)>65535) throw new Error('Invalid pinned TLS port')
}
const boundedPem = (value:Certificate) => {
  if (!(typeof value === 'string' || value instanceof Uint8Array) || (typeof value === 'string' ? Buffer.byteLength(value) : value.length)>32768)
    throw new Error('Invalid pinned TLS key/certificate length')
  return typeof value === 'string' ? value : Buffer.from(value)
}
function mlDsaLeaf(value:Certificate) {
  const cert = new X509Certificate(boundedPem(value))
  // The trusted configuration distributes exact self-signed end certificates,
  // not delegated CA credentials or a trust-on-first-use discovery result.
  if (cert.ca || cert.publicKey.asymmetricKeyType !== 'ml-dsa-87' || cert.subject !== cert.issuer || !cert.verify(cert.publicKey))
    throw new Error('Expected self-signed ML-DSA-87 end certificate')
  return cert
}
const pinKey = (pin:Buffer) => createHash('sha512').update(pin).digest('hex')
function assertSocket(socket:TLSSocket, expected:Buffer, alpn:string) {
  if (!socket.authorized || socket.getProtocol()!=='TLSv1.3' || socket.alpnProtocol!==alpn ||
    socket.getCipher().standardName!=='TLS_AES_256_GCM_SHA384' ||
    !socket.getSharedSigalgs().some(name=>/ml-dsa-87|mldsa87/i.test(name)))
    throw new Error('Peer did not authenticate with the required PQ TLS profile and namespace')
  const received=socket.getPeerCertificate().raw
  if (!received || !received.equals(expected)) throw new Error('Peer certificate pin mismatch')
  mlDsaLeaf(received)
  const negotiated=(socket as TLSSocket & {getNegotiatedGroup?:()=>string}).getNegotiatedGroup
  if (typeof negotiated==='function' && negotiated.call(socket)?.toLowerCase()!=='secp384r1mlkem1024')
    throw new Error('Peer negotiated an unexpected TLS key agreement group')
}

/** Four-byte byte length followed by kind, ID length, bounded ASCII ID, payload.
 * TLS authenticates the stream. This is application framing, not a crypto protocol.
 * No clustering, compression, implicit message IDs or alternate legacy decoding. */
class FrameReader {
  #header=Buffer.alloc(4)
  #offset=0
  #body?:Buffer
  receive(chunk:Buffer, handle:(body:Buffer)=>void) {
    let position=0
    while(position<chunk.length) {
      const target=this.#body??this.#header
      const length=Math.min(target.length-this.#offset,chunk.length-position)
      chunk.copy(target,this.#offset,position,position+length)
      position+=length;this.#offset+=length
      if(this.#offset!==target.length) continue
      this.#offset=0
      if(this.#body) {
        const body=this.#body;this.#body=undefined;handle(body)
      } else {
        const size=this.#header.readUInt32BE()
        if(size<4 || size>MAX_FRAME) throw new Error('Invalid pinned TLS frame length')
        this.#body=Buffer.alloc(size)
      }
    }
  }
}

class PqTlsPeer extends EventEmitter {
  readonly peerId:string
  readonly channelName:string
  readonly initiator:boolean
  readonly version:string
  get transportSecurity(){return this.#leaseGuard?PQ_LEASE_SECURITY:PQ_TLS_SECURITY}
  readonly bw={up:0,down:0}
  #socket:TLSSocket
  #closed=false
  #reader=new FrameReader()
  #pending=new Map<string,Pending>()
  #inbound=new Map<string,ReturnType<typeof setTimeout>>()
  #timeout:number
  #incoming:Incoming
  #leaseGuard?:()=>Promise<void>
  #leaseTimer?:ReturnType<typeof setInterval>
  #checkingIdle=false
  #receiveTail:Promise<void>=Promise.resolve()
  #queuedBytes=0
  #queuedFrames=0
  #outboundAdmission=0
  #outboundBytes=0
  constructor(socket:TLSSocket,peerId:string,version:string,initiator:boolean,timeout:number,incoming:Incoming,leaseGuard?:()=>Promise<void>) {
    super();this.#socket=socket;this.peerId=peerId;this.version=version;this.initiator=initiator
    this.channelName=`pq-tls:${peerId}`;this.#timeout=timeout;this.#incoming=incoming;this.#leaseGuard=leaseGuard
    socket.setKeepAlive(true,10_000)
    socket.on('data',chunk=>{ if(this.#closed)return;try{if(!Buffer.isBuffer(chunk))throw new Error('Expected binary TLS stream');this.#reader.receive(chunk,body=>this.#receiveFrame(body))}catch(error){this.#fail(error)} })
    socket.on('error',error=>this.#fail(error));socket.once('close',()=>this.#close())
    if(leaseGuard){
      this.#leaseTimer=setInterval(()=>{
        if(this.#checkingIdle||!this.connected)return
        this.#checkingIdle=true;void this.#checkLease().catch(error=>this.#fail(error)).finally(()=>{this.#checkingIdle=false})
      },LEASE_IDLE_CHECK);this.#leaseTimer.unref()
    }
  }
  get id(){return this.peerId}
  get remoteAddress(){return this.#socket.remoteAddress}
  get connected(){return !this.#closed&&!this.#socket.destroyed}
  async getNetworkStats(){return null}
  // Chain workers consume peer metadata only. Never serialize TLS material,
  // certificates, socket internals or request maps.
  toJSON(){return {peerId:this.peerId,channelName:this.channelName,version:this.version,bw:{...this.bw},transportSecurity:this.transportSecurity}}
  signal(){throw new Error('Signaling is disabled for pinned PQ TLS')}
  #fail(error:unknown){
    if(this.#closed)return
    this.destroy(error instanceof Error?error:new Error('Pinned TLS connection failed'))
  }
  #close(error=new Error('Pinned TLS connection closed')){
    if(this.#closed)return;this.#closed=true
    if(this.#leaseTimer)clearInterval(this.#leaseTimer)
    for(const entry of this.#pending.values()){clearTimeout(entry.timer);entry.reject(error)}
    this.#pending.clear();for(const timer of this.#inbound.values())clearTimeout(timer);this.#inbound.clear()
    this.emit('close')
  }
  destroy(error?:Error){this.#close(error);this.#socket.destroy()}
  async #checkLease(){
    if(!this.#leaseGuard)return
    if(!this.connected)throw new Error('Pinned TLS peer is disconnected')
    try{await this.#leaseGuard();if(!this.connected)throw new Error('Pinned TLS peer disconnected during lease verification')}
    catch(error){this.#fail(error);throw error}
  }
  #receiveFrame(body:Buffer){
    if(!this.#leaseGuard){this.#receive(body);return}
    if(this.#closed)return
    if(this.#queuedFrames>=MAX_PENDING||this.#queuedBytes+body.length>MAX_BUFFERED)throw new Error('PQ lease verification receive queue limit exceeded')
    this.#queuedFrames++;this.#queuedBytes+=body.length
    const next=this.#receiveTail.then(async()=>{if(this.#closed)return;await this.#checkLease();this.#receive(body)})
    this.#receiveTail=next.catch(error=>this.#fail(error)).finally(()=>{this.#queuedFrames--;this.#queuedBytes-=body.length})
  }
  #receive(body:Buffer){
    if(this.#closed)return
    const kind=body.readUInt8(0),len=body.readUInt16BE(1)
    if(![MESSAGE,REQUEST,RESPONSE].includes(kind)||len<1||len>MAX_ID||3+len>body.length)throw new Error('Invalid pinned TLS frame header')
    const raw=body.subarray(3,3+len),id=raw.toString('utf8')
    if(!idPattern.test(id)||Buffer.byteLength(id)!==len||(kind!==MESSAGE&&!requestPattern.test(id))||(kind===MESSAGE&&requestPattern.test(id)))throw new Error('Invalid pinned TLS frame ID')
    const data=new Uint8Array(body.buffer,body.byteOffset+3+len,body.length-3-len)
    this.bw.down+=data.length
    if(kind===RESPONSE){
      const pending=this.#pending.get(id);if(!pending)return // late/unsolicited responses cannot be application events
      this.#pending.delete(id);clearTimeout(pending.timer);pending.resolve(data);return
    }
    if(kind===REQUEST){
      if(this.#inbound.has(id)||this.#inbound.size>=MAX_PENDING)throw new Error('Duplicate or excessive inbound pinned TLS requests')
      const timer=setTimeout(()=>this.#inbound.delete(id),this.#timeout);timer.unref();this.#inbound.set(id,timer)
    }
    // Never dispatch an arbitrary remote frame ID as a global pubsub topic.
    this.#incoming({data,id,from:this.peerId,peer:this})
  }
  async #write(kind:number,id:string,data:Uint8Array):Promise<void>{
    if(!this.connected)return Promise.reject(new Error('Pinned TLS peer is disconnected'))
    if(!(data instanceof Uint8Array)||!idPattern.test(id)||(kind!==MESSAGE&&!requestPattern.test(id)))return Promise.reject(new Error('Invalid pinned TLS message'))
    const len=Buffer.byteLength(id),size=3+len+data.length
    if(size>MAX_FRAME||this.#socket.writableLength+size+4>MAX_BUFFERED)return Promise.reject(new Error('Pinned TLS message/buffer limit exceeded'))
    if(this.#leaseGuard&&(this.#outboundAdmission>=MAX_PENDING||this.#outboundBytes+size>MAX_BUFFERED))throw new Error('PQ lease verification send queue limit exceeded')
    const frame=Buffer.alloc(size+4);frame.writeUInt32BE(size,0);frame.writeUInt8(kind,4);frame.writeUInt16BE(len,5);frame.write(id,7,len,'ascii');frame.set(data,7+len)
    if(this.#leaseGuard){
      this.#outboundAdmission++;this.#outboundBytes+=size
      try{await this.#checkLease()}finally{this.#outboundAdmission--;this.#outboundBytes-=size}
      if(!this.connected||this.#socket.writableLength+size+4>MAX_BUFFERED||kind===REQUEST&&!this.#pending.has(id))throw new Error('Pinned TLS peer disconnected, request expired or buffer limit exceeded')
    }
    return new Promise((resolve,reject)=>{
      this.#socket.write(frame,error=>{if(error){reject(error);this.#fail(error)}else{this.bw.up+=data.length;resolve()}})
    })
  }
  async send(data:Uint8Array,id=randomUUID()){
    const inbound=this.#inbound.get(id)
    if(!inbound&&requestPattern.test(id))throw new Error('Pinned TLS reply no longer has a matching inbound request')
    if(inbound){this.#inbound.delete(id);clearTimeout(inbound)}
    await this.#write(inbound?RESPONSE:MESSAGE,id,data)
  }
  request(data:Uint8Array,explicitId?:string):Promise<Uint8Array>{
    if(explicitId!==undefined)return Promise.reject(new Error('Pinned TLS requests allocate fresh per-request IDs'))
    if(!this.connected||this.#pending.size>=MAX_PENDING)return Promise.reject(new Error('Pinned TLS request unavailable or limit exceeded'))
    const id=`rq-${randomUUID()}`
    return new Promise((resolve,reject)=>{
      const fail=(error:Error)=>{const entry=this.#pending.get(id);if(!entry)return;this.#pending.delete(id);clearTimeout(entry.timer);reject(error)}
      const timer=setTimeout(()=>fail(new Error('Pinned TLS request timed out')),this.#timeout);timer.unref()
      this.#pending.set(id,{resolve,reject,timer});void this.#write(REQUEST,id,data).catch(fail)
    })
  }
}

/** Private static peer mesh: no discovery, relays, public endpoints or fallback.
 * Certificate pins are provisioned out of band and cryptographically checked
 * before any authenticated data enters the application. This is Node-only. */
export default class PqTlsClient {
  static readonly discoveryProtocolVersion=3
  static readonly pqTransportVersion=1
  static readonly pqLeaseAdmissionVersion=1
  readonly namespace:Readonly<Namespace>
  readonly peerId:string
  readonly id:string
  readonly version:string
  readonly starsConfig=Object.freeze([])
  get transportSecurity(){return this.#directory?PQ_LEASE_SECURITY:PQ_TLS_SECURITY}
  ready:Promise<void>
  #key:Buffer|string
  #cert:string
    #listen:{host:string;port:number}
  #peers=new Map<string,Peer>()
  #pinned=new Map<string,Peer>()
  #connections=new Map<string,PqTlsPeer>()
  #sockets=new Set<Socket>()
  #dialing=new Set<string>()
  #retries=new Map<string,ReturnType<typeof setTimeout>>()
  #retryDelay=new Map<string,number>()
  #generation=0
  #server?:Server
  #stopped=true
  #closing?:Promise<void>
  #reinitializing?:Promise<void>
  #event:string
  #timeout:number
  #pubsub:PubSub
  #directory?:PqDiscoveryDirectory
  #leaseChecks=new Map<string,{tail:Promise<void>;pending:number}>()
  /** Optional verified directory is an additional private-loopback admission
   * requirement, never a source of automatically dialed addresses. Static
   * callers retain their explicitly provisioned private-test mode. */
  constructor(options:PqTlsOptions,directory?:PqDiscoveryDirectory){
    assertNetworkOptions(options);ownKeys(options.transport,['kind','pqTls'])
    if(options.transport.kind!=='pq-tls'||!Array.isArray(options.stars)||options.stars.length!==0)throw new Error('Pinned PQ TLS requires no stars or fallback')
    assertId(options.peerId);this.peerId=options.peerId;this.id=options.peerId
    this.namespace=normalizeNamespace({network:options.network,protocolVersion:options.protocolVersion,...(options.chainId!==undefined?{chainId:options.chainId}:{})})
    this.version=this.namespace.protocolVersion
    if(directory!==undefined){
      if(typeof directory.assertCurrentCertificate!=='function'||namespaceKey(directory.namespace)!==namespaceKey(this.namespace))throw new Error('PQ lease directory namespace mismatch')
      this.#directory=directory
    }
    const tls=options.transport.pqTls;ownKeys(tls,['identity','listen','peers','requestTimeoutMs'])
    ownKeys(tls.identity,['certificate','key']);ownKeys(tls.listen,['host','port']);endpoint(tls.listen.host,tls.listen.port)
    const cert=mlDsaLeaf(tls.identity.certificate);this.#cert=cert.toString();this.#key=boundedPem(tls.identity.key)
    const key=createPrivateKey(this.#key)
    if(key.asymmetricKeyType!=='ml-dsa-87'||!createPublicKey(key).export({format:'der',type:'spki'}).equals(cert.publicKey.export({format:'der',type:'spki'})))throw new Error('Pinned TLS local certificate/key mismatch')
    this.#listen={...tls.listen}
    this.#timeout=tls.requestTimeoutMs??REQUEST_TIMEOUT
    if(!Number.isSafeInteger(this.#timeout)||this.#timeout<100||this.#timeout>REQUEST_TIMEOUT)throw new Error('Invalid pinned TLS request timeout')
        if(!Array.isArray(tls.peers)||tls.peers.length<1||tls.peers.length>MAX_PEERS)throw new Error('Pinned TLS requires a bounded nonempty explicit peer list')
    // OpenSSL trust lookup for self-signed anchors is subject-indexed.
    // Distinct pinned keys with indistinguishable subjects can cause a valid
    // mesh member to be rejected by the PKI stage before pin verification.
    const subjects = new Set([cert.subject])
    for(const remote of tls.peers){
      ownKeys(remote,['peerId','host','port','servername','certificate']);assertId(remote.peerId);endpoint(remote.host,remote.port)
      if(typeof remote.servername!=='string'||!remote.servername||remote.servername.length>253)throw new Error('Pinned TLS requires expected server name')
      const c=mlDsaLeaf(remote.certificate),pin=pinKey(c.raw)
      if (subjects.has(c.subject)) throw new Error('Pinned TLS certificates require unique subjects')
      subjects.add(c.subject)
      if(remote.peerId===this.peerId||this.#peers.has(remote.peerId)||c.raw.equals(cert.raw)||this.#pinned.has(pin))throw new Error('Duplicate pinned TLS peer/certificate')
      const {peerId,host,port,servername}=remote
      // Pair identities and chain namespace are in TLS ALPN, authenticated by
      // the handshake transcript; inconsistent peer-ID mappings cannot connect.
      const alpn=`netpeer-pq-tls/1/${createHash('sha512').update(JSON.stringify([namespaceKey(this.namespace),...[this.peerId,peerId].sort()])).digest('hex')}`
      const peer={peerId,host,port,servername,cert:c.toString(),pin:c.raw,alpn}
      this.#peers.set(peer.peerId,peer);this.#pinned.set(pin,peer)
    }
    this.#event=options.connectEvent??'peer:connected'
    const realm=globalThis as typeof globalThis & {pubsub?:PubSub}
    this.#pubsub=realm.pubsub??(realm.pubsub=new PubSub())
    this.ready=this.#start();void this.ready.catch(()=>{})
  }
  get connections(){return Object.fromEntries(this.#connections)}
  get peers(){return [...this.#connections]}
  get bw(){return this.peers.reduce((sum,[,peer])=>({up:sum.up+peer.bw.up,down:sum.down+peer.bw.down}),{up:0,down:0})}
  getPeer(peerId:string){return this.#connections.get(peerId)}
  async #assertLease(remote:Peer){
    if(!this.#directory)return
    // Each frame/handshake needs a fresh read, never another operation's
    // earlier successful result. Serialize and bound outstanding checks even
    // if the backing directory stalls. Timed-out queued checks are skipped.
    let state=this.#leaseChecks.get(remote.peerId)
    if(!state){state={tail:Promise.resolve(),pending:0};this.#leaseChecks.set(remote.peerId,state)}
    if(state.pending>=MAX_PENDING)throw new Error('PQ lease verification queue limit exceeded')
    let expired=false
    const pending=state.tail.catch(()=>{}).then(async()=>{
      if(expired)throw new Error('PQ lease verification timed out')
      const record=await this.#directory!.assertCurrentCertificate(remote.peerId,remote.pin)
      const endpoint=record.lease.endpoint
      if(endpoint.host!==remote.host||endpoint.port!==remote.port||endpoint.servername!==remote.servername)throw new Error('Current PQ lease endpoint does not match configured peer')
    })
    state.pending++;state.tail=pending
    const queue=state
    void pending.finally(()=>{queue.pending--;if(queue.pending===0&&this.#leaseChecks.get(remote.peerId)===queue)this.#leaseChecks.delete(remote.peerId)}).catch(()=>{})
    let timer:ReturnType<typeof setTimeout>|undefined
    try{await Promise.race([pending,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new Error('PQ lease verification timed out'))},LEASE_CHECK_TIMEOUT);timer.unref()})])}
    finally{if(timer)clearTimeout(timer)}

  }
  #watch(socket:Socket){this.#sockets.add(socket);socket.once('close',()=>this.#sockets.delete(socket))}
  async #start(){
    this.#stopped=false;const generation=++this.#generation
    const server=createServer({...PQ_TLS_PROFILE,key:this.#key,cert:this.#cert,ca:[...this.#peers.values()].map(peer=>peer.cert),
      requestCert:true,ALPNProtocols:[...this.#peers.values()].map(peer=>peer.alpn),handshakeTimeout:HANDSHAKE_TIMEOUT},socket=>{
      try{
        const raw=socket.getPeerCertificate().raw,peer=raw&&this.#pinned.get(pinKey(raw))
        if(!peer||peer.peerId>=this.peerId)throw new Error('Unlisted or noncanonical pinned TLS dialer')
        assertSocket(socket,peer.pin,peer.alpn)
        const onAdmissionError=()=>socket.destroy()
        socket.once('error',onAdmissionError)
        void this.#accept(socket,peer,false,generation).catch(()=>socket.destroy()).finally(()=>socket.off('error',onAdmissionError))
      }catch{socket.destroy()}
    })
    this.#server=server;server.maxConnections=MAX_PEERS*2+8
    server.on('connection',socket=>this.#watch(socket));server.on('tlsClientError',()=>{})
    server.on('error',()=>{if(server.listening)void this.close()})
    try{await new Promise<void>((resolve,reject)=>{
      const finish=(error?:Error)=>{server.off('listening',onListen);server.off('error',onError);server.off('close',onClose);error?reject(error):resolve()}
      const onListen=()=>finish(),onError=(error:Error)=>finish(error),onClose=()=>finish(new Error('Pinned TLS listener closed during startup'))
      server.once('listening',onListen);server.once('error',onError);server.once('close',onClose)
      try{server.listen(this.#listen.port,this.#listen.host)}catch(error){finish(error as Error)}
    })}
    catch(error){await this.close();throw error}
    if(this.#stopped||generation!==this.#generation)return
    for(const peer of this.#peers.values())if(this.peerId<peer.peerId)this.#dial(peer,generation)
  }
  async #accept(socket:TLSSocket,remote:Peer,initiator:boolean,generation:number){
    if(this.#stopped||generation!==this.#generation||this.#connections.has(remote.peerId)){socket.destroy();return}
    // No application frame can enter before the live TLS pin and current
    // trusted lease have both been validated. Pause the socket during lookup.
    socket.pause()
    try{await this.#assertLease(remote)}catch{socket.destroy();return}
    if(socket.destroyed||this.#stopped||generation!==this.#generation||this.#connections.has(remote.peerId)){socket.destroy();return}
    this.#watch(socket)
    const peer=new PqTlsPeer(socket,remote.peerId,this.version,initiator,this.#timeout,message=>this.#pubsub.publishVerbose('peer:data',message),this.#directory?()=>this.#assertLease(remote):undefined)
    this.#connections.set(remote.peerId,peer);this.#retryDelay.delete(remote.peerId)
    peer.once('close',()=>{
      if(this.#connections.get(remote.peerId)!==peer)return
      this.#connections.delete(remote.peerId);this.#schedule(remote,generation)
    })
    this.#pubsub.publishVerbose(this.#event,remote.peerId)
    socket.resume()
  }
  #schedule(peer:Peer,generation:number){
    if(this.#stopped||generation!==this.#generation||this.peerId>=peer.peerId||this.#retries.has(peer.peerId)||this.#connections.has(peer.peerId))return
    const delay=this.#retryDelay.get(peer.peerId)??250
    this.#retryDelay.set(peer.peerId,Math.min(delay*2,5000))
    const timer=setTimeout(()=>{this.#retries.delete(peer.peerId);this.#dial(peer,generation)},delay)
    timer.unref();this.#retries.set(peer.peerId,timer)
  }
  #dial(peer:Peer,generation:number){
    if(this.#stopped||generation!==this.#generation||this.#dialing.has(peer.peerId)||this.#connections.has(peer.peerId))return
    this.#dialing.add(peer.peerId)
    void this.#dialAuthorized(peer,generation)
  }
  async #dialAuthorized(peer:Peer,generation:number){
    try{await this.#assertLease(peer)}catch{
      if(generation===this.#generation){this.#dialing.delete(peer.peerId);this.#schedule(peer,generation)}
      return
    }
    if(this.#stopped||generation!==this.#generation)return
    let socket:TLSSocket
    try{
      socket=connect({...PQ_TLS_PROFILE,key:this.#key,cert:this.#cert,ca:peer.cert,
        host:peer.host,port:peer.port,servername:peer.servername,ALPNProtocols:[peer.alpn]})
    }catch{this.#dialing.delete(peer.peerId);this.#schedule(peer,generation);return}
    this.#watch(socket)
    // A close after reinit must not change the new generation's dial lock.
    const finish=()=>{clearTimeout(timer);if(generation===this.#generation)this.#dialing.delete(peer.peerId)}
    const timer=setTimeout(()=>socket.destroy(),HANDSHAKE_TIMEOUT);timer.unref()
    socket.once('error',()=>socket.destroy())
    socket.once('close',()=>{finish();this.#schedule(peer,generation)})
    socket.once('secureConnect',()=>{
      try{assertSocket(socket,peer.pin,peer.alpn);void this.#accept(socket,peer,true,generation).finally(finish).catch(()=>socket.destroy())}catch{finish();socket.destroy()}
    })
  }
  connect(peerId:string){
    const peer=this.#peers.get(peerId);if(!peer)throw new Error('Peer is not configured in pinned PQ TLS')
    if(this.peerId<peerId)this.#dial(peer,this.#generation)
  }
  reconnect(peerId:string){this.#connections.get(peerId)?.destroy();this.connect(peerId)}
  connectWebTransport(){throw new Error('WebTransport is disabled for pinned PQ TLS')}
  setupStar(){throw new Error('Star discovery is disabled for pinned PQ TLS')}
  circuitRequest(){return Promise.reject(new Error('Circuit relay is disabled for pinned PQ TLS'))}
  onCircuit(){throw new Error('Circuit relay is disabled for pinned PQ TLS')}
  offCircuit(){}
  onServerData(){throw new Error('Server relay is disabled for pinned PQ TLS')}
  offServerData(){}
  async close(){
    if(this.#closing)return this.#closing
    this.#stopped=true;++this.#generation
    this.#closing=Promise.resolve().then(async()=>{
      for(const timer of this.#retries.values())clearTimeout(timer);this.#retries.clear();this.#retryDelay.clear();this.#dialing.clear()
      for(const peer of this.#connections.values())peer.destroy();this.#connections.clear()
      for(const socket of this.#sockets)socket.destroy();this.#sockets.clear()
      const server=this.#server;this.#server=undefined
      if(server)await new Promise<void>(resolve=>{try{server.close(()=>resolve())}catch{resolve()}})
    })
    try{await this.#closing}finally{this.#closing=undefined}
  }
  async reinit(){
    if(this.#reinitializing)return this.#reinitializing
    this.#reinitializing=(async()=>{await this.close();await(this.ready=this.#start())})()
    try{await this.#reinitializing}finally{this.#reinitializing=undefined}
  }
}
