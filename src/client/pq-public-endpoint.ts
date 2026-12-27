/** Prelaunch resolved-address authorization boundary. No resolver, dialer,
 * listener, peer-discovery service or public transport is enabled here.
 * The caller must enforce separate network egress and negotiate/authenticate
 * the reviewed PQ TLS profile, then check the actual connected socket. */
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { PqDiscoveryDirectory, PqDiscoveryEndpoint } from './pq-discovery.js'

type Address = Readonly<{address:string;family:4|6}>
type Lease = NonNullable<Awaited<ReturnType<PqDiscoveryDirectory['active']>>>
type Scope = PqDiscoveryDirectory['namespace']
export type PublicPqResolver = (hostname:string,signal:AbortSignal)=>Promise<readonly Address[]>
export interface PublicPqEgressPolicy {
  authorizeEndpoint(scope:Scope,peerId:string,endpoint:PqDiscoveryEndpoint):boolean
  authorizeAddress(scope:Scope,peerId:string,endpoint:PqDiscoveryEndpoint,address:Address):boolean
}
/** Immutable single-dial authorization, not a connected/authenticated peer.
 * Use host (literal address) and family, NOT the advertised hostname, as the
 * socket destination. Keep the signed servername for TLS SNI and SAN checks.
 * No DNS fallback is permitted. */
export type PublicPqDialTarget = Readonly<{
  peerId:string;host:string;family:4|6;port:number;servername:string;certificate:string;pin:string;
  sequence:string;expiresAt:number;autoSelectFamily:false;lookup:LookupFunction
}>
const MAX_ADDRESSES=32,MAX_PENDING=16,LOOKUP_DEADLINE_MS=2000,PREPARED_LIFETIME_MS=3000,HANDSHAKE_LIFETIME_MS=10000
const v4Blocked=new BlockList(),v6Blocked=new BlockList(),v6Global=new BlockList()
/** Deliberately conservative policy: block all IANA special-purpose ranges,
 * even globally reachable exceptions, plus multicast/reserved. IANA lists
 * were reviewed 2026-12-27; this is not a routability guarantee. */
for(const [address,bits] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],['192.52.193.0',24],
  ['192.88.99.0',24],['192.168.0.0',16],['192.175.48.0',24],['198.18.0.0',15],['198.51.100.0',24],
  ['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]
] as const)v4Blocked.addSubnet(address,bits,'ipv4')
v6Global.addSubnet('2000::',3,'ipv6')
for(const [address,bits] of [
  ['2001::',23],['2001:db8::',32],['2002::',16],['2620:4f:8000::',48],['3fff::',20]
] as const)v6Blocked.addSubnet(address,bits,'ipv6')
function ordinaryPublicAddress(value:unknown,expectedFamily?:number):Address {
  if(typeof value!=='string'||value.length>45||value.includes('%'))throw Error('Invalid public IP literal')
  const family=isIP(value)
  if((family!==4&&family!==6)||(expectedFamily!==undefined&&family!==expectedFamily))throw Error('Invalid public IP literal or family')
  if(family===4){
    if(v4Blocked.check(value,'ipv4'))throw Error('Restricted public IP address')
    return Object.freeze({address:value,family})
  }
  if(!v6Global.check(value,'ipv6')||v6Blocked.check(value,'ipv6'))throw Error('Restricted public IP address')
  const address=new URL(`http://[${value}]`).hostname.slice(1,-1)
  return Object.freeze({address,family})
}
const blockedSuffixes=['alt','arpa','corp','example','home','internal','invalid','lan','local','localhost','onion','test','example.com','example.net','example.org']
function publicDns(value:unknown):string{
  if(typeof value!=='string'||value.length>253||!value.includes('.')||value!==value.toLowerCase()||
    !value.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?![\s\S])/.test(label))||
    blockedSuffixes.some(suffix=>value===suffix||value.endsWith('.'+suffix)))throw Error('Restricted or noncanonical public DNS name')
  // URL parsing rejects numeric aliases, normalization and ambiguous IPv4.
  try{if(isIP(value)||new URL('http://'+value).hostname!==value)throw Error('Noncanonical name')}
  catch{throw Error('Restricted or noncanonical public DNS name')}
  return value
}
function validateEndpoint(endpoint:PqDiscoveryEndpoint){
  if(!Number.isSafeInteger(endpoint.port)||endpoint.port<1||endpoint.port>65535)throw Error('Invalid public endpoint port')
  publicDns(endpoint.servername)
  if(isIP(endpoint.host)){
    const ip=ordinaryPublicAddress(endpoint.host)
    if(ip.address!==endpoint.host)throw Error('Noncanonical advertised IP')
    return ip
  }
  if(publicDns(endpoint.host)!==endpoint.servername)throw Error('Signed DNS endpoint does not match server name')
  return undefined
}
const snapshot=(lease:Lease)=>JSON.stringify(lease)
const rejectLookup:LookupFunction=(_hostname,_options,callback)=>callback(Error('Secondary DNS lookup is forbidden'),'',0)
type Attempt={record:string;endpoint:PqDiscoveryEndpoint;address:Address;deadline:number;phase:'prepared'|'checking'|'connecting'|'finished'}

export class PublicPqEndpointGuard {
  #directory:PqDiscoveryDirectory
  #resolve:PublicPqResolver
  #policy:PublicPqEgressPolicy
  #pending=0
  #attempts=new WeakMap<PublicPqDialTarget,Attempt>()
  constructor(directory:PqDiscoveryDirectory,resolver:PublicPqResolver,policy:PublicPqEgressPolicy){
    if(typeof directory?.active!=='function'||typeof directory.assertCurrentCertificate!=='function'||typeof resolver!=='function'||
      typeof policy?.authorizeEndpoint!=='function'||typeof policy.authorizeAddress!=='function')throw Error('Explicit directory, resolver and egress policy required')
    this.#directory=directory;this.#resolve=resolver;this.#policy=policy
  }
  /** An unresponsive resolver/store cannot accumulate more than MAX_PENDING
   * operations. A non-cooperating resolver retains its slot until settled,
   * even after its caller times out; this deliberately fails closed. */
  async #bounded<T>(work:(signal:AbortSignal)=>Promise<T>):Promise<T>{
    if(this.#pending>=MAX_PENDING)throw Error('Public endpoint authorization capacity exhausted')
    this.#pending++
    const controller=new AbortController(),deadline=performance.now()+LOOKUP_DEADLINE_MS
    let timer:ReturnType<typeof setTimeout>|undefined
    const pending=Promise.resolve().then(()=>work(controller.signal)).finally(()=>{this.#pending--})
    try{
      const result=await Promise.race([pending,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{controller.abort();reject(Error('Public endpoint authorization timed out'))},LOOKUP_DEADLINE_MS)
      })])
      if(performance.now()>deadline){controller.abort();throw Error('Public endpoint authorization timed out')}
      return result
    }finally{if(timer!==undefined)clearTimeout(timer)}
  }
  #permitEndpoint(peerId:string,endpoint:PqDiscoveryEndpoint){
    if(this.#policy.authorizeEndpoint(this.#directory.namespace,peerId,endpoint)!==true)throw Error('Public endpoint not authorized by egress policy')
  }
  #permitAddress(peerId:string,endpoint:PqDiscoveryEndpoint,address:Address){
    this.#permitEndpoint(peerId,endpoint)
    if(this.#policy.authorizeAddress(this.#directory.namespace,peerId,endpoint,address)!==true)throw Error('Resolved public address not authorized by egress policy')
  }
  async prepare(peerId:string):Promise<PublicPqDialTarget>{
    return this.#bounded(async signal=>{
      const lease=await this.#directory.active(peerId);signal.throwIfAborted()
      if(!lease)throw Error('No current trusted public lease')
      const exact=snapshot(lease),endpoint=lease.lease.endpoint
      const literal=validateEndpoint(endpoint)
      this.#permitEndpoint(peerId,endpoint)
      const resolved=literal?[literal]:await this.#resolve(endpoint.host,signal)
      signal.throwIfAborted()
      if(!Array.isArray(resolved)||!resolved.length||resolved.length>MAX_ADDRESSES)throw Error('Invalid or overlarge public DNS answer')
      const seen=new Set<string>(),addresses:Address[]=[]
      // Reject the entire answer on any restricted, invalid or disallowed
      // address, not just choose a seemingly safe alternative.
      for(const value of resolved){
        if(!value||(value.family!==4&&value.family!==6))throw Error('Invalid public DNS answer family')
        const address=ordinaryPublicAddress(value.address,value.family)
        this.#permitAddress(peerId,endpoint,address)
        if(!seen.has(address.address)){seen.add(address.address);addresses.push(address)}
      }
      const current=await this.#directory.active(peerId);signal.throwIfAborted()
      if(!current||snapshot(current)!==exact)throw Error('Public lease changed during resolution')
      // Recheck local authorization for the entire answer after the await.
      for(const address of addresses)this.#permitAddress(peerId,endpoint,address)
      const address=addresses[0]
      const target:PublicPqDialTarget=Object.freeze({
        peerId,host:address.address,family:address.family,port:endpoint.port,servername:endpoint.servername,
        certificate:lease.lease.certificate,pin:lease.lease.pin,sequence:lease.sequence,expiresAt:lease.lease.expiresAt,autoSelectFamily:false,lookup:rejectLookup
      })
      this.#attempts.set(target,{record:exact,endpoint,address,deadline:performance.now()+PREPARED_LIFETIME_MS,phase:'prepared'})
      return target
    })
  }
  async assertBeforeConnect(target:PublicPqDialTarget):Promise<void>{
    const attempt=this.#attempts.get(target)
    if(!attempt||attempt.phase!=='prepared')throw Error('Foreign or already-used public dial authorization')
    attempt.phase='checking'
    try{await this.#bounded(async signal=>{
      if(performance.now()>attempt.deadline)throw Error('Public dial authorization expired')
      const current=await this.#directory.active(target.peerId);signal.throwIfAborted()
      if(!current||snapshot(current)!==attempt.record||performance.now()>attempt.deadline)throw Error('Public dial authorization changed or expired')
      this.#permitAddress(target.peerId,attempt.endpoint,attempt.address)
      attempt.deadline=performance.now()+HANDSHAKE_LIFETIME_MS;attempt.phase='connecting'
    })}catch(error){attempt.phase='finished';throw error}
  }
  /** Call after successful profile, mutual TLS and servername authentication,
   * before application traffic. The actual literal IP/port and certificate
   * must match a single prepared attempt and the current signed lease. */
  async assertConnectedTarget(target:PublicPqDialTarget,remote:{address:string;port:number},certificate:Uint8Array):Promise<void>{
    const attempt=this.#attempts.get(target)
    if(!attempt||attempt.phase!=='connecting')throw Error('Foreign or already-used public connected authorization')
    attempt.phase='finished'
    if(!(certificate instanceof Uint8Array)||!certificate.length||certificate.length>32768)throw Error('Invalid presented public TLS certificate')
    const presented=Uint8Array.from(certificate)
    const actual=ordinaryPublicAddress(remote.address,target.family)
    if(actual.address!==target.host||remote.port!==target.port)throw Error('Connected endpoint differs from exact authorized address')
    await this.#bounded(async signal=>{
      if(performance.now()>attempt.deadline)throw Error('Public handshake authorization expired')
      const current=await this.#directory.assertCurrentCertificate(target.peerId,presented);signal.throwIfAborted()
      if(snapshot(current)!==attempt.record||performance.now()>attempt.deadline)throw Error('Public lease changed during handshake')
      this.#permitAddress(target.peerId,attempt.endpoint,attempt.address)
    })
  }
}
