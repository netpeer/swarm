import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign, verify, X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import PubSub from '@vandeurenglenn/little-pubsub'
import PqTlsClient from '../exports/pq-tls.js'
import { mkdtemp, readFile, writeFile, rm, mkdir, unlink, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FilePqDiscoveryStore } from '../exports/pq-discovery-store.js'
import { PqDiscoveryDirectory, pqDiscoveryIdentity, signPqDiscoveryRecord } from '../exports/pq-discovery.js'
import { createNetwork, namespaceKey } from '../exports/namespace.js'

const scope={network:createNetwork('ebbc3219-1fbf-4e53-9e09-3438b130c495','discovery-fixture'),protocolVersion:'v1',chainId:'fixture:chain'}
const endpoint={host:'127.0.0.1',port:19001,servername:'localhost'}
const encode=value=>Buffer.from(JSON.stringify(value),'utf8').toString('base64url')
const decode=value=>JSON.parse(Buffer.from(value,'base64url').toString('utf8'))
function resign(token,key,mutate,{header=false,rawPayload}={}){
  const [protectedPart,payloadPart]=token.split('.')
  const value=decode(header?protectedPart:payloadPart);mutate?.(value)
  const parts=[header?encode(value):protectedPart,rawPayload?Buffer.from(rawPayload,'utf8').toString('base64url'):header?payloadPart:encode(value)]
  return `${parts.join('.')}.${sign(null,Buffer.from(parts.join('.'),'ascii'),key).toString('base64url')}`
}
class FixtureStore {
  states=new Map()
  key(scope,id){return `${scope}\n${id}`}
  async read(scope,id){return structuredClone(this.states.get(this.key(scope,id)))}
  async compareAndSet(scope,id,expected,next){
    const k=this.key(scope,id)
    if(this.states.get(k)?.token!==expected)return false
    this.states.set(k,structuredClone(next));return true
  }
  // Serializable fixture snapshot models persisted state after process restart.
  // Production must transact this state durably and protect against rollback.
  snapshot(){return JSON.stringify([...this.states])}
  static resume(snapshot){const store=new FixtureStore();store.states=new Map(JSON.parse(snapshot));return store}
}
async function transportCert(dir,name,subject,{identityKey,servername='localhost',algorithm='ML-DSA-87'}={}){
  const key=join(dir,`${name}.key.pem`),certificate=join(dir,`${name}.cert.pem`)
  const keyArgs=identityKey?['-key',key]:['-newkey',algorithm,...(algorithm==='EC'?['-pkeyopt','ec_paramgen_curve:prime256v1']:[]),'-noenc','-keyout',key]
  if(identityKey)await writeFile(key,identityKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
  execFileSync('openssl',['req','-x509',...keyArgs,'-out',certificate,'-days','1','-subj',`/CN=${subject}`,
    '-addext',`subjectAltName=DNS:${servername}`,'-addext','basicConstraints=critical,CA:FALSE',
    '-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
  return readFile(certificate)
}
const identity=()=>generateKeyPairSync('ml-dsa-87')
const lease=(key,cert,sequence,issuedAt,overrides={},namespace=scope)=>signPqDiscoveryRecord(key,namespace,
  {kind:'lease',sequence:String(sequence),issuedAt,expiresAt:issuedAt+120,endpoint,certificate:cert,...overrides})
const revoke=(key,seq,issuedAt)=>signPqDiscoveryRecord(key,scope,{kind:'revoke',sequence:String(seq),issuedAt})
const fromCert=cert=>new X509Certificate(cert).raw
const pin=cert=>createHash('sha512').update(fromCert(cert)).digest('base64url')

let directory,routing,other,a,b,otherCertificate,wrongSan,classical,sameKey,wrongSubject,now,trust,policy
const clock=()=>now
function setup(store=new FixtureStore(),namespace=scope){return {store,dir:new PqDiscoveryDirectory(namespace,store,policy,clock)}}
test.before(async()=>{
  directory=await mkdtemp(join(tmpdir(),'swarm-pq-discovery-'))
  routing=identity();other=identity()
  const subject=pqDiscoveryIdentity(routing.publicKey).certificateCommonName
  a=await transportCert(directory,'a',subject);b=await transportCert(directory,'b',subject)
  otherCertificate=await transportCert(directory,'other',pqDiscoveryIdentity(other.publicKey).certificateCommonName)
  wrongSan=await transportCert(directory,'wrong-san',subject,{servername:'elsewhere.invalid'})
  classical=await transportCert(directory,'classical',subject,{algorithm:'EC'})
  sameKey=await transportCert(directory,'same-key',subject,{identityKey:routing.privateKey})
  wrongSubject=await transportCert(directory,'wrong-subject','wrong')
  now=Math.floor(Date.now()/1000)+2
  trust=new Set([pqDiscoveryIdentity(routing.publicKey).peerId])
  policy={isTrustedPeer:(scope,id)=>trust.has(id),authorizeEndpoint:(scope,id,endpoint)=>endpoint.host==='127.0.0.1'&&endpoint.port===19001&&endpoint.servername==='localhost'}
})
test.after(async()=>{if(directory)await rm(directory,{force:true,recursive:true})})

test('RFC9964 AKP, RFC7638/9278 thumbprints and pure ML-DSA compact JWS bind chain, peer identity and exact transport pin',async()=>{
  const {dir}=setup(),id=pqDiscoveryIdentity(routing.publicKey),start=now
  const token=lease(routing.privateKey,a,1,start)
  const [h,p,s]=token.split('.'),header=decode(h),payload=decode(p)
  const hash=createHash('sha512').update(JSON.stringify({alg:'ML-DSA-87',kty:'AKP',pub:id.jwk.pub})).digest('base64url')
  assert.equal(header.alg,'ML-DSA-87');assert.equal(header.kid,`urn:ietf:params:oauth:jwk-thumbprint:sha-512:${hash}`)
  assert.equal(payload.peerId,`pq-peer-${hash}`);assert.equal(Buffer.from(s,'base64url').length,4627)
  assert(verify(null,Buffer.from(`${h}.${p}`,'ascii'),routing.publicKey,Buffer.from(s,'base64url')))
  const admitted=await dir.admit(token);assert.deepEqual(admitted.namespace,scope);assert.equal(admitted.lease.pin,pin(a))
  assert.equal((await dir.active(id.peerId)).lease.certificate,fromCert(a).toString('base64url'))
  assert.equal((await dir.assertCurrentCertificate(id.peerId,fromCert(a))).lease.pin,pin(a))
  await assert.rejects(dir.assertCurrentCertificate(id.peerId,fromCert(b)),/No matching/)
})

test('unknown self-certified identity, cross-chain replay, downgraded header, altered payload, duplicate fields and spoofed peer ID fail closed',async()=>{
  const {dir,store}=setup(),token=lease(routing.privateKey,a,1,now)
  await assert.rejects(dir.admit(lease(other.privateKey,otherCertificate,1,now)),/Untrusted/)
  await assert.rejects(dir.admit(lease(routing.privateKey,a,1,now,{}, {...scope,chainId:'foreign'})),/another chain/)
  await assert.rejects(dir.admit(lease(routing.privateKey,a,1,now,{}, {...scope,protocolVersion:'older'})),/another chain/)
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.alg='none',{header:true})),/protected/)
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.alg='ES256',{header:true})),/protected/)
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.jwk={alg:'EdDSA'},{header:true})),/protected/)
  const [h,p,s]=token.split('.'),changed=decode(p);changed.sequence='2'
  await assert.rejects(dir.admit(`${h}.${encode(changed)}.${s}`),/signature/)
  await assert.rejects(dir.admit(`${h}=${'.'+p+'.'+s}`),/bounded|base64/)
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.peerId='pq-peer-victim')),/bind identity/)
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.identity.priv='secret')),/schema/)
  const raw=Buffer.from(p,'base64url').toString('utf8').replace('"version":1','"version":1,"version":1')
  await assert.rejects(dir.admit(resign(token,routing.privateKey,undefined,{rawPayload:raw})),/Noncanonical/)
  assert.equal(store.states.size,0)
})

test('canonical wire fields reject all trailing line terminators, whitespace and ambiguous numeric DNS names',async()=>{
  const {dir,store}=setup(),token=lease(routing.privateKey,a,1,now)
  for(const suffix of ['\n','\r','\r\n','\u2028','\u2029',' ','\t']){
    assert.throws(()=>lease(routing.privateKey,a,'1'+suffix,now),/sequence/)
    await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.sequence='1'+suffix)),/sequence/)
    assert.throws(()=>lease(routing.privateKey,a,1,now,{endpoint:{...endpoint,servername:'localhost'+suffix}}),/canonical DNS/)
    await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.lease.endpoint.servername='localhost'+suffix)),/canonical DNS/)
    await assert.rejects(dir.admit(token+suffix),/bounded|base64/)
    await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.identity.pub+=suffix)),/base64/)
    for(const field of ['network','protocolVersion','chainId']){
      const altered={...scope,[field]:scope[field]+suffix}
      assert.throws(()=>lease(routing.privateKey,a,1,now,{},altered),/namespace|network|chain ID/)
      await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.namespace=altered)),/namespace|network|chain ID/)
    }
  }
  for(const host of ['127.0.0.01','0x7f000001','2130706433','127.1']){
    assert.throws(()=>lease(routing.privateKey,a,1,now,{endpoint:{...endpoint,host,servername:host}}),/canonical DNS/)
    await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>{value.lease.endpoint.host=host;value.lease.endpoint.servername=host})),/canonical DNS/)
  }
  assert.equal(store.states.size,0)
})

test('signed transport policy rejects unauthorized endpoints, wrong SAN/subject, classical or same TLS key and invalid pin/profile',async()=>{
  const {dir}=setup(),token=lease(routing.privateKey,a,1,now)
  await assert.rejects(dir.admit(lease(routing.privateKey,a,1,now,{endpoint:{...endpoint,host:'127.0.0.2'}})),/Unauthorized/)
  assert.throws(()=>lease(routing.privateKey,a,1,now,{endpoint:{...endpoint,host:'evil.invalid'}}),/mismatch/)
  assert.throws(()=>lease(routing.privateKey,a,1,now,{endpoint:{...endpoint,host:'127.0.0.1:12'}}),/canonical|endpoint/)
  for(const candidate of [wrongSan,classical,sameKey,wrongSubject]) {
    assert.throws(()=>lease(routing.privateKey,candidate,1,now),/certificate|keys must be separate/)
    // An attacker can bypass the convenience signer; the verifier must still
    // reject a mathematically valid signature from an authorized identity.
    const invalid=resign(token,routing.privateKey,record=>{record.lease.certificate=fromCert(candidate).toString('base64url');record.lease.pin=pin(candidate)})
    await assert.rejects(dir.admit(invalid),/certificate|keys must be separate/)
  }
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.lease.pin=Buffer.alloc(64).toString('base64url'))),/pin/)
  await assert.rejects(dir.admit(resign(token,routing.privateKey,value=>value.lease.profile='classical-transport')),/profile/)
})

test('durable sequence and exact retired-pin history reject replay and pin rollback across restart/expiry; revocation is terminal',async()=>{
  const {dir,store}=setup(),peerId=pqDiscoveryIdentity(routing.publicKey).peerId,start=now
  const first=lease(routing.privateKey,a,1,start)
  await dir.admit(first);await assert.rejects(dir.admit(first),/Replayed/)
  // Refresh within the same certificate does not retire it.
  await dir.admit(lease(routing.privateKey,a,2,start))
  const rotated=lease(routing.privateKey,b,3,start)
  await dir.admit(rotated)
  await assert.rejects(dir.assertCurrentCertificate(peerId,fromCert(a)),/No matching/)
  assert.equal((await dir.assertCurrentCertificate(peerId,fromCert(b))).sequence,'3')
  const resumed=setup(FixtureStore.resume(store.snapshot())).dir
  await assert.rejects(resumed.admit(first),/Replayed/)
  await assert.rejects(resumed.admit(lease(routing.privateKey,a,4,start)),/retired/)
  try{
    now=start+121;assert.equal(await resumed.active(peerId),undefined)
    await assert.rejects(resumed.admit(rotated),/Expired/)
    await resumed.admit(lease(routing.privateKey,b,4,now));assert.equal((await resumed.active(peerId)).sequence,'4')
    // Revocation persists without lease expiry and prevents resurrection.
    const tombstone=revoke(routing.privateKey,5,now);await resumed.admit(tombstone)
    assert.equal(await resumed.active(peerId),undefined)
    await assert.rejects(resumed.admit(lease(routing.privateKey,b,6,now)),/permanently revoked/)
    await assert.rejects(resumed.admit(tombstone),/permanently revoked/)
    await assert.rejects(resumed.admit(lease(other.privateKey,otherCertificate,1,now)),/Untrusted/)
    const nextPeer=pqDiscoveryIdentity(other.publicKey).peerId;trust.add(nextPeer)
    await resumed.admit(lease(other.privateKey,otherCertificate,1,now));assert.ok(await resumed.active(nextPeer));trust.delete(nextPeer)
    assert.equal(await resumed.active(nextPeer),undefined)
  }finally{now=start;trust.delete(pqDiscoveryIdentity(other.publicKey).peerId)}
})

test('future/oversized lease, noncanonical sequence and corrupt stored state fail; concurrent durable CAS preserves greatest accepted sequence',async()=>{
  const {dir,store}=setup(),peerId=pqDiscoveryIdentity(routing.publicKey).peerId
  await assert.rejects(dir.admit(lease(routing.privateKey,a,1,now+60)),/Future/)
  assert.throws(()=>lease(routing.privateKey,a,'01',now),/sequence/)
  assert.throws(()=>lease(routing.privateKey,a,'18446744073709551616',now),/sequence/)
  assert.throws(()=>lease(routing.privateKey,a,1,now,{expiresAt:now+601}),/lease/)
  await assert.rejects(dir.admit('x'.repeat(65537)),/bounded/)
  await dir.admit(lease(routing.privateKey,a,1,now))
  const results=await Promise.allSettled([dir.admit(lease(routing.privateKey,a,2,now)),dir.admit(lease(routing.privateKey,a,3,now))])
  assert.equal((await dir.active(peerId)).sequence,'3');assert.equal(results[1].status,'fulfilled')
  const state=store.states.get(store.key(namespaceKey(scope),peerId));state.retiredPins=[pin(a)]
  await assert.rejects(dir.active(peerId),/Corrupt/)
  const never={read:async()=>undefined,compareAndSet:async()=>false},unconfirmed=setup(never).dir
  await assert.rejects(unconfirmed.admit(lease(routing.privateKey,a,1,now)),/admission not confirmed/)
  assert.equal(await unconfirmed.active(peerId),undefined)
})


test('private file store persists atomic watermark and retired pins across instances; stale lock and foreign/symlink file fail closed',async()=>{
  const root=join(directory,'watermarks'),peerId=pqDiscoveryIdentity(routing.publicKey).peerId,start=now
  const firstStore=await FilePqDiscoveryStore.open(root),first=setup(firstStore).dir
  await first.admit(lease(routing.privateKey,a,1,start));await first.admit(lease(routing.privateKey,b,2,start))
  // The persistence API itself must not accept noncanonical wire values,
  // even when a caller bypasses the verifier.
  const key=namespaceKey(scope),state=await firstStore.read(key,peerId)
  for(const suffix of ['\n','\r','\r\n','\u2028','\u2029',' ','\t']){
    await assert.rejects(firstStore.read(key,peerId+suffix),/storage scope/)
    await assert.rejects(firstStore.compareAndSet(key,peerId,state.token,{...state,token:state.token+suffix}),/persisted/)
    await assert.rejects(firstStore.compareAndSet(key,peerId,state.token,{...state,retiredPins:[pin(a)+suffix]}),/persisted/)
  }
  const reopened=await FilePqDiscoveryStore.open(root),second=setup(reopened).dir
  assert.equal((await second.active(peerId)).lease.pin,pin(b))
  const childCode=`import {FilePqDiscoveryStore} from ${JSON.stringify(new URL('../exports/pq-discovery-store.js',import.meta.url).href)};
    import {PqDiscoveryDirectory} from ${JSON.stringify(new URL('../exports/pq-discovery.js',import.meta.url).href)};
    import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
    const input=JSON.parse(readFileSync(0,'utf8'));
    const store=await FilePqDiscoveryStore.open(input.root),dir=new PqDiscoveryDirectory(input.scope,store,
      {isTrustedPeer:(_,id)=>id===input.peerId,authorizeEndpoint:()=>true},()=>input.now);
    assert.equal((await dir.active(input.peerId)).lease.pin,input.pin);
    await assert.rejects(dir.admit(input.old),/Replayed/);console.log('cross-process watermark survived');`
  const child=execFileSync(process.execPath,['--input-type=module','-e',childCode],{input:JSON.stringify({root,scope,peerId,now:start,pin:pin(b),old:lease(routing.privateKey,a,1,start)}),timeout:5000,encoding:'utf8'})
  assert.match(child,/cross-process watermark survived/)
  await assert.rejects(second.admit(lease(routing.privateKey,a,3,start)),/retired/)
  await assert.rejects(second.admit(lease(routing.privateKey,a,1,start)),/Replayed/)
  // Two independent store instances update through real file locks and atomic
  // durable rename, not an in-process mutex or a read-then-blind-write.
  const third=setup(await FilePqDiscoveryStore.open(root)).dir
  const results=await Promise.allSettled([second.admit(lease(routing.privateKey,b,3,start)),third.admit(lease(routing.privateKey,b,4,start))])
  assert(results.some(result=>result.status==='fulfilled'))
  if((await second.active(peerId)).sequence!=='4')await third.admit(lease(routing.privateKey,b,4,start))
  assert.equal((await first.active(peerId)).sequence,'4')
  const file=join(root,`${createHash('sha512').update(JSON.stringify([namespaceKey(scope),peerId])).digest('hex')}.json`)
  // A leftover exclusive lock after a killed writer is never stolen.
  await writeFile(`${file}.lock`,'synthetic abandoned lock',{flag:'wx',mode:0o600})
  await assert.rejects(second.admit(lease(routing.privateKey,b,5,start)),/admission not confirmed/)
  assert.equal((await first.active(peerId)).sequence,'4')
  await unlink(`${file}.lock`)
  await second.admit(revoke(routing.privateKey,5,start));assert.equal(await third.active(peerId),undefined)
  await assert.rejects(setup(await FilePqDiscoveryStore.open(root)).dir.admit(lease(routing.privateKey,b,6,start)),/permanently revoked/)
  const malformed=join(directory,'foreign-state.json');await writeFile(malformed,'{}',{mode:0o600})
  await unlink(file);await symlink(malformed,file)
  await assert.rejects(third.active(peerId),/ELOOP|symbolic link/i)
  const sharedRoot=join(directory,'insecure-watermarks');await mkdir(sharedRoot,{mode:0o755})
  await assert.rejects(FilePqDiscoveryStore.open(sharedRoot),/private and owner-controlled/)
})


async function leaseMesh(t,{admit=true,directoryMode=true,tag='mesh'}={}){

  const localA=identity(),localB=identity(),idA=pqDiscoveryIdentity(localA.publicKey),idB=pqDiscoveryIdentity(localB.publicKey)
  const cA=await transportCert(directory,tag+'-a',idA.certificateCommonName),cB=await transportCert(directory,tag+'-b',idB.certificateCommonName)
  const keyA=await readFile(join(directory,tag+'-a.key.pem')),keyB=await readFile(join(directory,tag+'-b.key.pem'))
  // Hold both port reservations concurrently to avoid duplicate ports, then
  // release immediately before starting the private TLS fixtures.
  const sockets=[createServer(),createServer()]
  for(const socket of sockets){socket.listen(0,'127.0.0.1');await once(socket,'listening')}
  const [portA,portB]=sockets.map(socket=>socket.address().port)
  await Promise.all(sockets.map(socket=>new Promise(resolve=>socket.close(resolve))))
  const issued=Math.floor(Date.now()/1000)+2
  const endA={...endpoint,port:portA},endB={...endpoint,port:portB}
  let current=issued,trustA=true,received=0,receivedA=0
  const rootA=join(directory,tag+'-admission-a'),rootB=join(directory,tag+'-admission-b')
  const policyA={isTrustedPeer:(_,id)=>trustA&&id===idB.peerId,authorizeEndpoint:(_,id,end)=>id===idB.peerId&&end.host==='127.0.0.1'&&end.servername==='localhost'}
  const policyB={isTrustedPeer:(_,id)=>id===idA.peerId,authorizeEndpoint:(_,id,end)=>id===idA.peerId&&JSON.stringify(end)===JSON.stringify(endA)}
  const admittedA=new PqDiscoveryDirectory(scope,await FilePqDiscoveryStore.open(rootA),policyA,()=>current)
  const admittedB=new PqDiscoveryDirectory(scope,await FilePqDiscoveryStore.open(rootB),policyB,()=>current)
  const writerA=new PqDiscoveryDirectory(scope,await FilePqDiscoveryStore.open(rootA),policyA,()=>current)
  const tokenA=lease(localB.privateKey,cB,1,issued,{endpoint:endB}),tokenB=lease(localA.privateKey,cA,1,issued,{endpoint:endA})
  assert.equal(await admittedA.active(idB.peerId),undefined)
  if(admit){await writerA.admit(tokenA);await admittedB.admit(tokenB)}
  const remoteB={peerId:idB.peerId,...endB,certificate:cB},remoteA={peerId:idA.peerId,...endA,certificate:cA}
  const previous=globalThis.pubsub,clients=[]
  t.after(async()=>{for(const client of clients)await client.close();globalThis.pubsub=previous})
  const configure=(id,cert,key,end,remote)=>({...scope,peerId:id.peerId,stars:[],transport:{kind:'pq-tls',pqTls:{
    identity:{certificate:cert,key},listen:{host:end.host,port:end.port},peers:[remote],requestTimeoutMs:3000
  }}})
  const busA=new PubSub();globalThis.pubsub=busA;const A=new PqTlsClient(configure(idA,cA,keyA,endA,remoteB),directoryMode?admittedA:undefined);clients.push(A)
  const busB=new PubSub();globalThis.pubsub=busB;const B=new PqTlsClient(configure(idB,cB,keyB,endB,remoteA),directoryMode?admittedB:undefined);clients.push(B)
  busA.subscribe('peer:data',message=>{receivedA++;void message.peer.send(message.data,message.id).catch(()=>{})})
  busB.subscribe('peer:data',message=>{assert.equal(message.from,idA.peerId);received++;void message.peer.send(message.data,message.id).catch(()=>{})})
  await Promise.all([A.ready,B.ready])
  const wait=async(predicate,label)=>{const deadline=Date.now()+5000;while(!predicate()){if(Date.now()>deadline)throw Error(label);await new Promise(r=>setTimeout(r,25))}}
  return {A,B,idA,idB,localB,cB,issued,endB,writerA,admittedA,admittedB,tokenA,tokenB,wait,received:()=>received,receivedA:()=>receivedA,expire:()=>{current=issued+121},removeTrust:()=>{trustA=false}}
}

test('live trusted lease gates initial private PQ TLS connection, then permits authenticated exchange', {timeout:15000}, async t=>{
  const m=await leaseMesh(t,{admit:false,tag:'gated'})
  await m.admittedB.admit(m.tokenB)
  await new Promise(r=>setTimeout(r,800))
  assert.equal(m.A.getPeer(m.idB.peerId),undefined)
  assert.equal(m.B.getPeer(m.idA.peerId),undefined)
  assert.equal(m.received(),0)
  await m.writerA.admit(m.tokenA)
  await m.wait(()=>m.A.getPeer(m.idB.peerId)&&m.B.getPeer(m.idA.peerId),'Verified lease peers did not connect')
  const connected=m.A.getPeer(m.idB.peerId);assert.equal(connected.transportSecurity.postQuantum,true);assert.equal(connected.transportSecurity.leaseAdmission,'trusted-directory-v1')
  assert.deepEqual([...await connected.request(Uint8Array.of(1,3,7,255))],[1,3,7,255])
  await m.writerA.admit(lease(m.localB.privateKey,m.cB,2,m.issued,{endpoint:m.endB,expiresAt:m.issued+180}))
  assert.deepEqual([...await connected.request(Uint8Array.of(2,4,8))],[2,4,8])
  assert.equal(connected,m.A.getPeer(m.idB.peerId))
})
for(const kind of ['revoke','expiry','rotation','endpoint','policy']){
  test(`live lease ${kind} stops application frames and disconnects the private PQ TLS peer`,{timeout:15000},async t=>{
    const m=await leaseMesh(t,{tag:kind})
    await m.wait(()=>m.A.getPeer(m.idB.peerId)&&m.B.getPeer(m.idA.peerId),'Verified lease peers did not connect')
    const connected=m.A.getPeer(m.idB.peerId)
    assert.deepEqual([...await connected.request(Uint8Array.of(1,3,7,255))],[1,3,7,255]);assert.equal(m.received(),1)
    if(kind==='revoke')await m.writerA.admit(revoke(m.localB.privateKey,2,m.issued))
    if(kind==='expiry')m.expire()
    if(kind==='rotation'){
      const changed=await transportCert(directory,'rotated',m.idB.certificateCommonName)
      await m.writerA.admit(lease(m.localB.privateKey,changed,2,m.issued,{endpoint:m.endB}))
    }
    if(kind==='endpoint')await m.writerA.admit(lease(m.localB.privateKey,m.cB,2,m.issued,{endpoint:{...m.endB,port:m.endB.port===65535?65534:m.endB.port+1}}))
    if(kind==='policy')m.removeTrust()
    // Idle revocation must proactively disconnect, not merely wait for the next request.
    if(kind==='revoke'){
      const incoming=m.B.getPeer(m.idA.peerId)
      if(incoming)await assert.rejects(incoming.request(Uint8Array.of(9)))
      assert.equal(m.receivedA(),0,'Revoked peer must not dispatch an incoming frame')
    }else if(kind!=='policy')await assert.rejects(connected.request(Uint8Array.of(9)))
    await m.wait(()=>!m.A.getPeer(m.idB.peerId)&&!m.B.getPeer(m.idA.peerId),'Stale PQ session did not disconnect')
    assert.equal(m.received(),1,'No application message may pass after invalidation')
    m.A.connect(m.idB.peerId);m.B.connect(m.idA.peerId)
    await new Promise(r=>setTimeout(r,800))
    assert.equal(m.A.getPeer(m.idB.peerId),undefined);assert.equal(m.B.getPeer(m.idA.peerId),undefined)
  })
}
