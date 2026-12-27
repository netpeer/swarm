/** Offline trust boundary for an experimental PQ peer directory.
 * Standard compact JWS (RFC 7515) + ML-DSA-87 JWK (RFC 9964) and thumbprints
 * (RFC 7638/9278). No network, discovery service, dialer or custom cryptography.
 * Signed discovery metadata is not proof of chain membership, endpoint control,
 * or a live authenticated PQ TLS connection. */
import { createHash, createPublicKey, sign, verify, X509Certificate, type KeyObject } from 'node:crypto'
import { isIP } from 'node:net'
import { normalizeNamespace, namespaceKey, type Namespace } from '../namespace.js'

const ALG='ML-DSA-87' as const
const TYPE='netpeer-pq-discovery+jws'
const PROFILE='native-pinned-pq-tls-v1' as const
export const MAX_PQ_DISCOVERY_LEASE_SECONDS=600
const MAX_CERT_LIFETIME_SECONDS=7*24*60*60
const MAX_CERT_BYTES=32768,MAX_TOKEN_BYTES=65536,MAX_RETIRED_PINS=256
const CLOCK_SKEW_SECONDS=30
const MAX_SEQUENCE=(1n<<64n)-1n
const decoder=new TextDecoder('utf-8',{fatal:true})
const b64Pattern=/^[A-Za-z0-9_-]+(?![\s\S])/

type PublicJwk={alg:typeof ALG;kty:'AKP';pub:string}
type BoundNamespace=Readonly<Namespace & {chainId:string}>
export type PqDiscoveryEndpoint=Readonly<{host:string;port:number;servername:string}>
type Lease=Readonly<{expiresAt:number;profile:typeof PROFILE;endpoint:PqDiscoveryEndpoint;certificate:string;pin:string}>
type RecordBase=Readonly<{version:1;namespace:BoundNamespace;peerId:string;identity:Readonly<PublicJwk>;sequence:string;issuedAt:number}>
type Record=RecordBase & ({kind:'lease';lease:Lease}|{kind:'revoke';lease:null})
export type PqDiscoveryInput=Readonly<{sequence:string;issuedAt:number}> & (
  {kind:'lease';expiresAt:number;endpoint:PqDiscoveryEndpoint;certificate:string|Uint8Array} | {kind:'revoke'}
)
export type PqDiscoveryState=Readonly<{token:string;retiredPins:readonly string[]}>
/** Storage must durably and atomically compare the *exact prior token* and
 * commit the next token AND all retired pins together, across processes.
 * No deletion/eviction of expired/revoked watermarks. An absent value means
 * this is a genuinely new peer in this chain namespace, not a read error or
 * reset. The caller must prevent rollback of its trusted local state. */
export interface AtomicPqDiscoveryStore {
  read(scope:string,peerId:string):Promise<PqDiscoveryState|undefined>
  compareAndSet(scope:string,peerId:string,expectedToken:string|undefined,next:PqDiscoveryState):Promise<boolean>
}
export interface PqDiscoveryPolicy {
  /** Explicit routing identities admitted by a trusted local/chain policy;
   * possession of an arbitrary self-certified key is not admission. */
  isTrustedPeer:(scope:BoundNamespace,peerId:string)=>boolean
  /** Application-specific endpoint policy; not a DNS rebinding/SSRF defence
   * by itself. A future dialer must resolve/recheck the actual destination. */
  authorizeEndpoint:(scope:BoundNamespace,peerId:string,endpoint:PqDiscoveryEndpoint)=>boolean
}

function exactKeys(value:unknown,keys:readonly string[]) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key)))
    throw new Error('Invalid PQ discovery schema')
}
function decode64(value:unknown,maxBytes:number,exactBytes?:number):Buffer {
  if(typeof value!=='string'||value.length>Math.ceil(maxBytes*4/3)||!b64Pattern.test(value))throw new Error('Invalid PQ discovery base64url')
  const bytes=Buffer.from(value,'base64url')
  if(bytes.length>maxBytes||(exactBytes!==undefined&&bytes.length!==exactBytes)||bytes.toString('base64url')!==value)throw new Error('Noncanonical PQ discovery base64url or length')
  return bytes
}
function json64(value:unknown){return Buffer.from(JSON.stringify(value),'utf8').toString('base64url')}
function parseJson64(value:string,maxBytes:number){
  const text=decoder.decode(decode64(value,maxBytes));return {text,value:JSON.parse(text)}
}
function bindNamespace(value:unknown):BoundNamespace {
  const scope=normalizeNamespace(value)
  if(!scope.chainId||[scope.network,scope.protocolVersion,scope.chainId].some(label=>/\s/.test(label)))throw new Error('PQ discovery requires a validated chain ID and canonical namespace')
  return Object.freeze({network:scope.network,protocolVersion:scope.protocolVersion,chainId:scope.chainId})
}
function canonicalJwk(value:unknown):Readonly<PublicJwk>{
  exactKeys(value,['alg','kty','pub']);const jwk=value as PublicJwk
  if(jwk.alg!==ALG||jwk.kty!=='AKP')throw new Error('PQ discovery requires ML-DSA-87 AKP')
  decode64(jwk.pub,2592,2592)
  // RFC 7638/9964 lexicographic required members; no private key parameters.
  return Object.freeze({alg:ALG,kty:'AKP',pub:jwk.pub})
}
const thumb=(jwk:PublicJwk,hash:'sha512'|'sha384')=>createHash(hash).update(JSON.stringify(jwk),'utf8').digest('base64url')
function routingIdentity(jwk:PublicJwk){
  const digest=thumb(jwk,'sha512')
  return Object.freeze({jwk,peerId:`pq-peer-${digest}`,kid:`urn:ietf:params:oauth:jwk-thumbprint:sha-512:${digest}`,
    // Unique 64-character common name avoids ambiguous self-signed TLS anchor
    // lookup. SHA-384 JWK thumbprint, not the longer peer ID. The TLS endpoint
    // is still verified against an explicit DNS SAN and exact certificate pin.
    certificateCommonName:thumb(jwk,'sha384')})
}
export function pqDiscoveryIdentity(key:KeyObject){
  if(!key||key.asymmetricKeyType!=='ml-dsa-87')throw new Error('PQ discovery identity must be ML-DSA-87')
  const publicKey=key.type==='private'?createPublicKey(key):key
  if(publicKey.type!=='public')throw new Error('Expected PQ discovery public key')
  return routingIdentity(canonicalJwk(publicKey.export({format:'jwk'})))
}
function parseSequence(value:unknown):string {
  if(typeof value!=='string'||!/^[1-9][0-9]{0,19}(?![\s\S])/.test(value)||BigInt(value)>MAX_SEQUENCE||BigInt(value).toString()!==value)throw new Error('Invalid PQ discovery sequence')
  return value
}
function epoch(value:unknown):number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0||value>253402300799)throw new Error('Invalid PQ discovery timestamp')
  return value
}
function dnsName(value:unknown):string {
  if(typeof value!=='string'||value.length>253||!value||value!==value.toLowerCase()||
    !value.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?![\s\S])/.test(label)))throw new Error('Invalid canonical DNS endpoint name')
  // Avoid ambiguous legacy IPv4 forms and DNS names a URL parser would
  // silently normalize to a different address (e.g. 127.0.0.01 or 0x7f000001).
  try { if(isIP(value)||new URL(`http://${value}`).hostname!==value)throw new Error('Noncanonical name') }
  catch { throw new Error('Invalid canonical DNS endpoint name') }
  return value
}
function canonicalEndpoint(value:unknown):PqDiscoveryEndpoint {
  exactKeys(value,['host','port','servername']);const input=value as PqDiscoveryEndpoint
  if(typeof input.host!=='string'||!Number.isSafeInteger(input.port)||input.port<1||input.port>65535)throw new Error('Invalid PQ discovery endpoint')
  const version=isIP(input.host)
  const host=version===6?new URL(`http://[${input.host}]`).hostname.slice(1,-1):version===4?input.host:dnsName(input.host)
  if(host!==input.host)throw new Error('Noncanonical IP endpoint')
  const servername=dnsName(input.servername)
  // Hostname endpoints cannot borrow an unrelated certificate name. Literal
  // IPs use a separately declared, signed DNS SAN expectation.
  if(!version&&host!==servername)throw new Error('DNS endpoint and server name mismatch')
  return Object.freeze({host,port:input.port,servername})
}
function canonicalRecord(value:unknown):Readonly<Record>{
  exactKeys(value,['version','namespace','peerId','identity','sequence','issuedAt','kind','lease']);const input=value as Record
  if(input.version!==1)throw new Error('Unsupported PQ discovery version')
  const namespace=bindNamespace(input.namespace),identity=canonicalJwk(input.identity),routing=routingIdentity(identity)
  if(input.peerId!==routing.peerId)throw new Error('PQ discovery peer ID does not bind identity')
  const sequence=parseSequence(input.sequence),issuedAt=epoch(input.issuedAt)
  const base={version:1 as const, namespace,peerId:routing.peerId,identity,sequence,issuedAt}
  if(input.kind==='revoke'){
    if(input.lease!==null)throw new Error('Invalid PQ discovery revocation')
    return Object.freeze({...base,kind:'revoke',lease:null})
  }
  if(input.kind!=='lease')throw new Error('Invalid PQ discovery record kind')
  exactKeys(input.lease,['expiresAt','profile','endpoint','certificate','pin'])
  const lease=input.lease,expiresAt=epoch(lease.expiresAt)
  if(expiresAt<=issuedAt||expiresAt-issuedAt>MAX_PQ_DISCOVERY_LEASE_SECONDS||lease.profile!==PROFILE)throw new Error('Invalid PQ transport lease/profile')
  const endpoint=canonicalEndpoint(lease.endpoint),certificate=lease.certificate,pin=lease.pin
  decode64(certificate,MAX_CERT_BYTES);decode64(pin,64,64)
  return Object.freeze({...base,kind:'lease',lease:Object.freeze({expiresAt,profile:PROFILE,endpoint,certificate,pin})})
}
function verifyTransportCertificate(record:Readonly<Record>,publicKey:KeyObject){
  if(record.kind!=='lease')return
  const lease=record.lease,der=decode64(lease.certificate,MAX_CERT_BYTES)
  const cert=new X509Certificate(der)
  if(!cert.raw.equals(der)||cert.ca||cert.publicKey.asymmetricKeyType!=='ml-dsa-87'||cert.subject!==cert.issuer||!cert.verify(cert.publicKey))throw new Error('Invalid pinned PQ TLS end certificate')
  if(cert.publicKey.export({format:'der',type:'spki'}).equals(publicKey.export({format:'der',type:'spki'})))throw new Error('Discovery and TLS keys must be separate')
  if(cert.subject!==`CN=${routingIdentity(record.identity).certificateCommonName}`||!cert.checkHost(lease.endpoint.servername,{subject:'never',wildcards:false,partialWildcards:false,multiLabelWildcards:false,singleLabelSubdomains:false}))throw new Error('TLS certificate does not bind the peer subject and exact DNS SAN')
  const from=Date.parse(cert.validFrom),to=Date.parse(cert.validTo)
  if(!Number.isFinite(from)||!Number.isFinite(to)||from>record.issuedAt*1000||to<lease.expiresAt*1000||to-from>MAX_CERT_LIFETIME_SECONDS*1000)throw new Error('TLS certificate validity does not cover the short lease')
  if(createHash('sha512').update(der).digest('base64url')!==lease.pin)throw new Error('TLS certificate pin does not match signed certificate')
}

/** Produce a standard RFC7515 compact JWS using pure ML-DSA (empty context,
 * RFC9964), from an explicit caller-supplied long-lived identity key. No key
 * creation, loading, persistence or network operations are performed here. */
export function signPqDiscoveryRecord(privateKey:KeyObject,namespace:Namespace,input:PqDiscoveryInput):string {
  if(privateKey.type!=='private'||privateKey.asymmetricKeyType!=='ml-dsa-87')throw new Error('Discovery signing requires an ML-DSA-87 private identity')
  const identity=pqDiscoveryIdentity(privateKey),base={version:1,namespace,peerId:identity.peerId,identity:identity.jwk,sequence:input.sequence,issuedAt:input.issuedAt}
  let raw:unknown
  if(input.kind==='revoke')raw={...base,kind:'revoke',lease:null}
  else if(input.kind==='lease'){
    if(!(typeof input.certificate==='string'||input.certificate instanceof Uint8Array)||Buffer.byteLength(input.certificate)>MAX_CERT_BYTES)throw new Error('Invalid TLS certificate length')
    const cert=new X509Certificate(input.certificate)
    raw={...base,kind:'lease',lease:{expiresAt:input.expiresAt,profile:PROFILE,endpoint:input.endpoint,certificate:cert.raw.toString('base64url'),pin:createHash('sha512').update(cert.raw).digest('base64url')}}
  }else throw new Error('Invalid PQ discovery kind')
  const record=canonicalRecord(raw)
  verifyTransportCertificate(record,createPublicKey(privateKey))
  const protectedHeader=json64({alg:ALG,typ:TYPE,kid:identity.kid}),payload=json64(record)
  const signingInput=`${protectedHeader}.${payload}`
  const signature=sign(null,Buffer.from(signingInput,'ascii'),privateKey)
  if(signature.length!==4627)throw new Error('Unexpected ML-DSA-87 signature length')
  return `${signingInput}.${signature.toString('base64url')}`
}

function verifyRecord(token:unknown,scope:BoundNamespace,trust?:(peerId:string)=>boolean):Readonly<Record>{
  if(typeof token!=='string'||token.length>MAX_TOKEN_BYTES||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+(?![\s\S])/.test(token))throw new Error('Invalid bounded compact discovery JWS')
  const [headerPart,payloadPart,signaturePart]=token.split('.')
  const header=parseJson64(headerPart,1024),payload=parseJson64(payloadPart,MAX_TOKEN_BYTES)
  const record=canonicalRecord(payload.value)
  if(payload.text!==JSON.stringify(record))throw new Error('Noncanonical discovery payload')
  if(namespaceKey(record.namespace)!==namespaceKey(scope))throw new Error('PQ discovery belongs to another chain namespace')
  const identity=routingIdentity(record.identity)
  const requiredHeader={alg:ALG,typ:TYPE,kid:identity.kid}
  if(header.text!==JSON.stringify(requiredHeader))throw new Error('Invalid protected discovery JWS header')
  if(trust&&trust(record.peerId)!==true)throw new Error('Untrusted PQ discovery identity')
  const signature=decode64(signaturePart,4627,4627)
  // Node's AKP support is required: do not fall back to another algorithm.
  const publicKey=createPublicKey({key:record.identity as any,format:'jwk'})
  if(publicKey.asymmetricKeyType!=='ml-dsa-87'||!verify(null,Buffer.from(`${headerPart}.${payloadPart}`,'ascii'),publicKey,signature))throw new Error('Invalid ML-DSA-87 discovery signature')
  verifyTransportCertificate(record,publicKey)
  return record
}
function verifyFresh(record:Readonly<Record>,now:number){
  if(record.issuedAt>now+CLOCK_SKEW_SECONDS)throw new Error('Future PQ discovery record')
  if(record.kind==='lease'&&record.lease.expiresAt<=now)throw new Error('Expired PQ discovery lease')
}
function storedState(value:PqDiscoveryState,scope:BoundNamespace,peerId:string):{record:Readonly<Record>;retiredPins:string[]}{
  exactKeys(value,['token','retiredPins'])
  const record=verifyRecord(value.token,scope)
  if(record.peerId!==peerId||!Array.isArray(value.retiredPins)||value.retiredPins.length>MAX_RETIRED_PINS)throw new Error('Corrupt PQ discovery watermark')
  const pins=[...value.retiredPins]
  for(const pin of pins)decode64(pin,64,64)
  if(new Set(pins).size!==pins.length||(record.kind==='lease'&&pins.includes(record.lease.pin)))throw new Error('Corrupt PQ discovery pin history')
  return {record,retiredPins:pins}
}

/** Offline candidate directory. It only returns a pin when the current signed
 * lease is trusted, fresh, and durably accepted. Callers must still perform
 * actual matching end-to-end TLS authentication before admitting traffic. */
export class PqDiscoveryDirectory {
  readonly namespace:BoundNamespace
  #scope:string
  #store:AtomicPqDiscoveryStore
  #policy:PqDiscoveryPolicy
  #clock:()=>number
  constructor(namespace:Namespace,store:AtomicPqDiscoveryStore,policy:PqDiscoveryPolicy,clock=()=>Math.floor(Date.now()/1000)){
    this.namespace=bindNamespace(namespace);this.#scope=namespaceKey(this.namespace)
    if(typeof store?.read!=='function'||typeof store.compareAndSet!=='function'||typeof policy?.isTrustedPeer!=='function'||typeof policy.authorizeEndpoint!=='function')throw new Error('PQ discovery needs an atomic durable store and explicit trust/endpoint policy')
    this.#store=store;this.#policy=policy;this.#clock=clock
  }
  #trusted(peerId:string){return this.#policy.isTrustedPeer(this.namespace,peerId)===true}
  #authorized(record:Readonly<Record>){
    if(!this.#trusted(record.peerId))throw new Error('Untrusted PQ discovery identity')
    if(record.kind==='lease'&&this.#policy.authorizeEndpoint(this.namespace,record.peerId,record.lease.endpoint)!==true)throw new Error('Unauthorized PQ discovery endpoint')
    verifyFresh(record,epoch(this.#clock()))
  }
  async admit(token:string):Promise<Readonly<Record>>{
    const record=verifyRecord(token,this.namespace,peerId=>this.#trusted(peerId))
    this.#authorized(record)
    for(let attempt=0;attempt<4;attempt++){
      const previous=await this.#store.read(this.#scope,record.peerId)
      let pins:string[]=[]
      if(previous!==undefined){
        const history=storedState(previous,this.namespace,record.peerId);pins=history.retiredPins
        if(history.record.kind==='revoke')throw new Error('PQ discovery identity permanently revoked; enroll a separately trusted new identity')
        if(BigInt(record.sequence)<=BigInt(history.record.sequence)||record.issuedAt<history.record.issuedAt)throw new Error('Replayed or rolled-back PQ discovery record')
        if(record.kind==='lease'){
          if(pins.includes(record.lease.pin))throw new Error('Cannot reactivate retired TLS certificate pin')
          if(record.lease.pin!==history.record.lease.pin){
            if(pins.length>=MAX_RETIRED_PINS)throw new Error('TLS pin history exhausted; enroll a separately trusted new identity')
            pins.push(history.record.lease.pin)
          }
        }
      }
      this.#authorized(record)
      const next=Object.freeze({token,retiredPins:Object.freeze(pins)})
      if(await this.#store.compareAndSet(this.#scope,record.peerId,previous?.token,next)){
        this.#authorized(record);return record
      }
    }
    throw new Error('Concurrent PQ discovery update; admission not confirmed')
  }
  async active(peerId:string):Promise<(Readonly<Record> & {kind:'lease';lease:Lease})|undefined>{
    if(!this.#trusted(peerId))return undefined
    const state=await this.#store.read(this.#scope,peerId)
    if(state===undefined)return undefined
    const {record}=storedState(state,this.namespace,peerId)
    if(record.kind!=='lease'||record.lease.expiresAt<=epoch(this.#clock()))return undefined
    this.#authorized(record);return record
  }
  /** Exact current certificate binding only, not a TLS authentication result.
   * The consumer must also verify possession/negotiation on the live TLS peer. */
  async assertCurrentCertificate(peerId:string,presentedDer:Uint8Array){
    if(!(presentedDer instanceof Uint8Array)||presentedDer.length>MAX_CERT_BYTES)throw new Error('Invalid presented TLS certificate')
    const lease=await this.active(peerId)
    if(!lease||!decode64(lease.lease.certificate,MAX_CERT_BYTES).equals(presentedDer))throw new Error('No matching current trusted TLS certificate pin')
    return lease
  }
}
