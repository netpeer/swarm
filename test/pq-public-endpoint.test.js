/** No real names are resolved or sockets opened. Public-looking addresses
 * are synthetic resolver results for verification only. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync,X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp,readFile,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { PqDiscoveryDirectory,pqDiscoveryIdentity,signPqDiscoveryRecord } from '../exports/pq-discovery.js'
import { PublicPqEndpointGuard } from '../exports/pq-public-endpoint.js'
import { createNetwork } from '../exports/namespace.js'

const scope={network:createNetwork('ebbc3219-1fbf-4e53-9e09-3438b130c495','public-endpoint-fixture'),protocolVersion:'v1',chainId:'fixture:chain'}
const name='node.fixture-network.net',endpoint={host:name,port:19001,servername:name}
const IPv4={address:'8.8.8.8',family:4},IPv6={address:'2606:4700::1111',family:6}
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}}
let root,key,peerId,cert,otherCert,start
test.before(async()=>{
  root=await mkdtemp(join(tmpdir(),'swarm-public-endpoint-fixture-'))
  key=generateKeyPairSync('ml-dsa-87').privateKey;const identity=pqDiscoveryIdentity(key);peerId=identity.peerId
  async function make(label){
    const path=join(root,label+'.pem')
    execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',join(root,label+'.key.pem'),'-out',path,
      '-days','1','-subj','/CN='+identity.certificateCommonName,'-addext','subjectAltName=DNS:'+[
        name,'node.internal','node.example.com','node.local','localhost','node.home.arpa','node.onion','node.test','node.alt'
      ].join(',DNS:'),'-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
    return readFile(path)
  }
  cert=await make('first');otherCert=await make('second');start=Math.floor(Date.now()/1000)+2
})
test.after(async()=>{if(root)await rm(root,{recursive:true,force:true})})
const der=pem=>new X509Certificate(pem).raw
async function fixture({end=endpoint,resolver=async()=>[IPv4,IPv6],authorizeEndpoint=()=>true,authorizeAddress=()=>true}={}){
  const values=new Map();let now=start,trust=true,count=0,egress=true
  const store={read:async(scope,id)=>values.get(scope+'\n'+id),compareAndSet:async(scope,id,expected,next)=>{
    const k=scope+'\n'+id;if(values.get(k)?.token!==expected)return false;values.set(k,next);return true
  }}
  const directory=new PqDiscoveryDirectory(scope,store,{isTrustedPeer:(_,id)=>trust&&id===peerId,authorizeEndpoint:()=>true},()=>now)
  const renew=async(sequence,options={})=>directory.admit(signPqDiscoveryRecord(key,scope,{kind:'lease',sequence:String(sequence),issuedAt:start,expiresAt:start+120,endpoint:end,certificate:cert,...options}))
  const revoke=async()=>directory.admit(signPqDiscoveryRecord(key,scope,{kind:'revoke',sequence:'2',issuedAt:start}))
  await renew(1)
  const guarded=new PublicPqEndpointGuard(directory,async(host,signal)=>{count++;return resolver(host,signal)},{
    authorizeEndpoint:(...args)=>egress&&authorizeEndpoint(...args),authorizeAddress:(...args)=>egress&&authorizeAddress(...args)
  })
  return {guarded,directory,renew,revoke,queries:()=>count,disableTrust:()=>{trust=false},disableEgress:()=>{egress=false},expire:()=>{now=start+121}}
}
async function connect(f,t,remote={address:t.host,port:t.port},certificate=der(cert)){
  await f.guarded.assertBeforeConnect(t)
  return f.guarded.assertConnectedTarget(t,remote,certificate)
}
test('real signed directory lease, exact literal dial target and signed servername, no secondary lookup; single-use verification',async()=>{
  const f=await fixture(),target=await f.guarded.prepare(peerId)
  assert.equal(f.queries(),1);assert.equal(target.host,IPv4.address);assert.equal(target.family,4);assert.equal(target.port,endpoint.port);assert.equal(target.servername,name)
  assert.equal(target.certificate,der(cert).toString('base64url'));assert.equal(target.sequence,'1');assert.equal(target.autoSelectFamily,false);assert(Object.isFrozen(target))
  target.lookup(name,{},error=>assert.match(error.message,/Secondary DNS lookup is forbidden/))
  await assert.rejects(f.guarded.assertBeforeConnect({...target}),/Foreign or already-used/)
  await connect(f,target)
  assert.equal(f.queries(),1);await assert.rejects(f.guarded.assertBeforeConnect(target),/already-used/)
  await assert.rejects(f.guarded.assertConnectedTarget(target,{address:target.host,port:target.port},der(cert)),/already-used/)
})
test('IPv6 canonical address and actual alternate spelling match; public literal needs no resolution',async()=>{
  const f=await fixture({resolver:async()=>[{address:'2606:4700:0000:0000:0000:0000:0000:1111',family:6}]})
  const target=await f.guarded.prepare(peerId);assert.equal(target.host,IPv6.address)
  await connect(f,target,{address:'2606:4700:0:0:0:0:0:1111',port:target.port})
  const literal=await fixture({end:{...endpoint,host:IPv4.address},resolver:()=>{throw Error('Unexpected DNS')}})
  await connect(literal,await literal.guarded.prepare(peerId));assert.equal(literal.queries(),0)
})
test('all reviewed IPv4 and IPv6 special-use ranges, mapped/translated addresses, multicast and zones are refused, including mixed answers',async()=>{
  const restricted4=['0.1.2.3','10.1.2.3','100.64.0.1','100.127.255.255','127.0.0.1','169.254.169.254','172.16.0.1','172.31.255.254','192.0.0.9','192.0.2.1','192.31.196.1','192.52.193.1','192.88.99.1','192.168.1.1','192.175.48.1','198.18.1.1','198.19.255.255','198.51.100.1','203.0.113.1','224.0.0.1','239.255.255.255','240.0.0.1','255.255.255.255']
  const restricted6=['::','::1','::ffff:8.8.8.8','::ffff:127.0.0.1','64:ff9b::808:808','64:ff9b:1::1','100::1','100:0:0:1::1','2001::1','2001:1::1','2001:db8::1','2002::1','2620:4f:8000::1','3fff::1','5f00::1','fc00::1','fd00::1','fe80::1','ff02::1']
  let answer
  const f=await fixture({resolver:async()=>answer})
  for(const [family,values] of [[4,restricted4],[6,restricted6]])for(const address of values){
    answer=[IPv4,{address,family}]
    await assert.rejects(f.guarded.prepare(peerId),/Restricted public IP address/,address)
  }
  answer=[{address:'fe80::1%en0',family:6}]
  await assert.rejects(f.guarded.prepare(peerId),/Invalid public IP literal/)
  for(const address of ['127.1','0x7f000001','2130706433','127.0.0.01','8.8.8.8\n','8.8.8.8:443','http://8.8.8.8']){
    answer=[{address,family:4}];await assert.rejects(f.guarded.prepare(peerId),/Invalid public IP literal/)
  }
  const literal=await fixture({end:{...endpoint,host:'127.0.0.1'}})
  await assert.rejects(literal.guarded.prepare(peerId),/Restricted public IP/);assert.equal(literal.queries(),0)
})
test('special DNS names rejected before resolver; missing policy, restricted port, untrusted peer and denied resolved address fail closed',async()=>{
  for(const host of ['node.internal','node.example.com','node.local','localhost','node.home.arpa','node.onion','node.test','node.alt']){
    const f=await fixture({end:{...endpoint,host,servername:host}})
    await assert.rejects(f.guarded.prepare(peerId),/Restricted or noncanonical public DNS name/);assert.equal(f.queries(),0)
  }
  const denied=await fixture({authorizeEndpoint:()=>false})
  await assert.rejects(denied.guarded.prepare(peerId),/not authorized/);assert.equal(denied.queries(),0)
  const mixed=await fixture({authorizeAddress:(_scope,_id,_end,address)=>address.family===4})
  await assert.rejects(mixed.guarded.prepare(peerId),/Resolved public address not authorized/)
  mixed.disableTrust();await assert.rejects(mixed.guarded.prepare(peerId),/No current trusted public lease/);assert.equal(mixed.queries(),1)
  assert.throws(()=>new PublicPqEndpointGuard(mixed.directory,undefined,{}),/Explicit directory/)
})
test('malformed DNS response, empty, excess, inconsistent IP family and resolver errors never select a fallback',async()=>{
  let answer
  const f=await fixture({resolver:async()=>answer})
  for(const value of [undefined,[],Array(33).fill(IPv4),[IPv4,null],[IPv4,{address:IPv6.address,family:4}],[IPv4,{address:IPv4.address,family:9}]]){
    answer=value;await assert.rejects(f.guarded.prepare(peerId),/DNS answer|IP literal/)
  }
  const broken=await fixture({resolver:async()=>{throw Error('Fixture resolver failure')}})
  await assert.rejects(broken.guarded.prepare(peerId),/Fixture resolver failure/);assert.equal(broken.queries(),1)
})
test('lease, trust or egress changes while resolving are rejected instead of using stale address',async()=>{
  for(const change of ['renew','revoke','disableTrust','disableEgress','expire']){
    const entered=deferred(),reply=deferred()
    const f=await fixture({resolver:async()=>{entered.resolve();return reply.promise}})
    const pending=f.guarded.prepare(peerId);await entered.promise
    if(change==='renew')await f.renew(2);else await f[change]()
    reply.resolve([IPv4])
    await assert.rejects(pending,/changed during resolution|not authorized/)
  }
})
test('current lease and egress rechecked before a dial and after actual endpoint/certificate authentication',async()=>{
  for(const change of ['renew','revoke','disableTrust','disableEgress','expire']){
    const f=await fixture(),target=await f.guarded.prepare(peerId)
    if(change==='renew')await f.renew(2);else await f[change]()
    await assert.rejects(f.guarded.assertBeforeConnect(target),/changed or expired|not authorized/)
    await assert.rejects(f.guarded.assertBeforeConnect(target),/already-used/)
  }
  for(const change of ['renew','revoke','disableTrust','disableEgress','expire']){
    const f=await fixture(),target=await f.guarded.prepare(peerId)
    await f.guarded.assertBeforeConnect(target)
    if(change==='renew')await f.renew(2);else await f[change]()
    await assert.rejects(f.guarded.assertConnectedTarget(target,{address:target.host,port:target.port},der(cert)),/changed during handshake|No matching current|not authorized/)
  }
})
test('pin rotation and concurrent/sibling authorization cannot reuse an old prepared connection',async()=>{
  const f=await fixture(),target=await f.guarded.prepare(peerId)
  const checking=f.guarded.assertBeforeConnect(target)
  await assert.rejects(f.guarded.assertBeforeConnect(target),/already-used/)
  await checking
  await f.renew(2,{certificate:otherCert})
  await assert.rejects(f.guarded.assertConnectedTarget(target,{address:target.host,port:target.port},der(cert)),/No matching current/)
  const fresh=await f.guarded.prepare(peerId)
  assert.equal(fresh.sequence,'2');assert.notEqual(fresh.pin,target.pin)
  const sibling=new PublicPqEndpointGuard(f.directory,async()=>[IPv4],{authorizeEndpoint:()=>true,authorizeAddress:()=>true})
  await assert.rejects(sibling.assertBeforeConnect(fresh),/Foreign or already-used/)
  await connect(f,fresh,undefined,der(otherCert))
})
test('connected address, port and exact current TLS certificate must match; failed attempt cannot be reused',async()=>{
  for(const bad of [{address:'8.8.4.4',port:endpoint.port},{address:IPv4.address,port:443},{address:'127.0.0.1',port:endpoint.port},{address:IPv6.address,port:endpoint.port}]){
    const f=await fixture(),target=await f.guarded.prepare(peerId)
    await f.guarded.assertBeforeConnect(target)
    await assert.rejects(f.guarded.assertConnectedTarget(target,bad,der(cert)),/differs from exact|Restricted public IP|Invalid public IP/)
    await assert.rejects(f.guarded.assertConnectedTarget(target,{address:target.host,port:target.port},der(cert)),/already-used/)
  }
  const f=await fixture(),target=await f.guarded.prepare(peerId)
  await f.guarded.assertBeforeConnect(target)
  await assert.rejects(f.guarded.assertConnectedTarget(target,{address:target.host,port:target.port},der(otherCert)),/No matching current/)
})
test('slow noncooperating resolver is bounded, abort signaled, late answers never authorize, finite pending capacity',async()=>{
  const wait=deferred(),signals=[]
  const f=await fixture({resolver:async(_host,signal)=>{signals.push(signal);return wait.promise}})
  const attempts=Array.from({length:16},()=>f.guarded.prepare(peerId))
  const settled=Promise.allSettled(attempts)
  await assert.rejects(f.guarded.prepare(peerId),/capacity exhausted/)
  const results=await settled
  assert(results.every(result=>result.status==='rejected'&&/timed out/.test(result.reason.message)))
  assert.equal(signals.length,16);assert(signals.every(signal=>signal.aborted))
  await assert.rejects(f.guarded.prepare(peerId),/capacity exhausted/)
  wait.resolve([IPv4]);await sleep(100)
  const target=await f.guarded.prepare(peerId);await connect(f,target)
})
test('prepared authorization has a bounded start lifetime and cannot be restarted',async()=>{
  const f=await fixture(),target=await f.guarded.prepare(peerId)
  await sleep(3050)
  await assert.rejects(f.guarded.assertBeforeConnect(target),/expired/)
  await assert.rejects(f.guarded.assertBeforeConnect(target),/already-used/)
})
