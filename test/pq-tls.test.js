import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import PubSub from '@vandeurenglenn/little-pubsub'
import LegacyClient from '../exports/client.js'
import PqTlsClient, { PQ_TLS_PROFILE } from '../exports/pq-tls.js'
import { createNetwork, namespaceKey } from '../exports/namespace.js'

const scope={network:createNetwork('ebbc3219-1fbf-4e53-9e09-3438b130c495','private-pq'),protocolVersion:'v1',chainId:'fixture:chain'}
async function cert(dir,name,subject=name) {
  const key=join(dir,`${name}.key.pem`),certificate=join(dir,`${name}.cert.pem`)
  execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',certificate,
    '-days','1','-subj',`/CN=${subject}`,'-addext','subjectAltName=DNS:localhost',
    '-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
  return {key:await readFile(key),certificate:await readFile(certificate)}
}
async function port(){const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p}
const wait=async(fn,label)=>{const end=Date.now()+7000;while(Date.now()<end){const result=fn();if(result)return result;await new Promise(r=>setTimeout(r,25))}throw Error(`Timed out: ${label}`)}
const config=(peerId,identity,listenPort,remotes,override={})=>({...scope,peerId,stars:[],transport:{kind:'pq-tls',pqTls:{identity,listen:{host:'127.0.0.1',port:listenPort},peers:remotes,requestTimeoutMs:1500}},...override})
const remote=(peerId,certificate,port)=>({peerId,certificate,port,host:'127.0.0.1',servername:'localhost'})
const make=(config)=>{const bus=new PubSub();globalThis.pubsub=bus;return {client:new PqTlsClient(config),bus}}
const protocol=(scope,ids)=>`netpeer-pq-tls/1/${createHash('sha512').update(JSON.stringify([namespaceKey(scope),...ids.sort()])).digest('hex')}`

test('direct pinned TLS peers authenticate actual frames, isolate request IDs, reject unsafe inputs and reconnect', {timeout:30000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'swarm-pq-tls-')),clients=[],previous=globalThis.pubsub
  t.after(async()=>{for(const client of clients)await client.close();globalThis.pubsub=previous;await rm(directory,{force:true,recursive:true})})
  const aCert=await cert(directory,'a'),bCert=await cert(directory,'b'),cCert=await cert(directory,'c'),sameSubject=await cert(directory,'distinct-b','b')
  const aPort=await port(),bPort=await port(),cPort=await port()
  const aOpts=config('a',aCert,aPort,[remote('b',bCert.certificate,bPort)]),bOpts=config('b',bCert,bPort,[remote('a',aCert.certificate,aPort)])
  assert.throws(()=>new LegacyClient(aOpts),/refusing classical fallback/)
  assert.throws(()=>new PqTlsClient({...aOpts,stars:['ws://127.0.0.1:1111']}),/no stars/)
  assert.throws(()=>new PqTlsClient({...aOpts,transport:{...aOpts.transport,fallback:{enabled:true}}}),/Invalid pinned/)
  assert.throws(()=>new PqTlsClient(config('a',aCert,aPort,[{...remote('b',bCert.certificate,bPort),host:'8.8.8.8'}])),/loopback/)
  assert.throws(()=>new PqTlsClient(config('a',aCert,aPort,[remote('b',bCert.certificate,bPort),remote('c',bCert.certificate,cPort)])),/Duplicate|unique subjects/)
  assert.throws(()=>new PqTlsClient(config('a',aCert,aPort,[remote('b',bCert.certificate,bPort),remote('c',sameSubject.certificate,cPort)])),/unique subjects/)
  assert.throws(()=>new PqTlsClient(config('a',bCert,aPort,[remote('b',bCert.certificate,bPort)])),/Duplicate|unique subjects/)
  const b=make(bOpts);clients.push(b.client);await b.client.ready
  let malformedEvents=0;b.bus.subscribe('peer:data',()=>malformedEvents++)
  // Even an authenticated, configured peer cannot allocate arbitrary buffers
  // or inject malformed application frames.
  const malformed=tlsConnect({...PQ_TLS_PROFILE,key:aCert.key,cert:aCert.certificate,ca:bCert.certificate,
    host:'127.0.0.1',port:bPort,servername:'localhost',ALPNProtocols:[protocol(scope,['a','b'])]})
  malformed.on('error',()=>{});await once(malformed,'secureConnect')
  const malformedClosed=once(malformed,'close');malformed.write(Buffer.from([0xff,0xff,0xff,0xff]));await malformedClosed
  await wait(()=>!b.client.getPeer('a'),'malformed peer removed');assert.equal(malformedEvents,0)
  const a=make(aOpts);clients.push(a.client);await a.client.ready
  const peerA=await wait(()=>a.client.getPeer('b'),'a connected to b'),peerB=await wait(()=>b.client.getPeer('a'),'b connected to a')
  assert.equal(peerA.transportSecurity.postQuantum,true);assert.equal(peerB.transportSecurity.profile,'native-pinned-pq-tls-v1')
  assert.equal(peerA.initiator,true);assert.equal(peerB.initiator,false)
  const metadata=JSON.parse(JSON.stringify(peerA))
  assert.deepEqual(Object.keys(metadata).sort(),['bw','channelName','peerId','transportSecurity','version'])
  assert.equal(metadata.peerId,'b');assert.equal(metadata.transportSecurity.postQuantum,true)
  const received=[];b.bus.subscribe('peer:data',msg=>{received.push(msg);if(msg.id.startsWith('rq-')&&msg.data[0]!==9)void msg.peer.send(msg.data,msg.id)})
  a.bus.subscribe('peer:data',msg=>received.push(msg))
  const payload=new Uint8Array(randomBytes(3*1024*1024));payload[0]=42
  const echoed=await peerA.request(payload);assert.deepEqual(echoed,payload);assert.equal(received[0].from,'a')
  await peerB.send(Uint8Array.of(3,4,5),'publication');assert.equal((await wait(()=>received.find(msg=>msg.id==='publication'),'pubsub')).from,'b')
  assert.deepEqual([...received.find(msg=>msg.id==='publication').data],[3,4,5])
  await assert.rejects(peerA.request(Uint8Array.of(1),'reusable-id'),/fresh/)
  await assert.rejects(peerA.send(new Uint8Array(8*1024*1024)),/limit/)
  await assert.rejects(a.client.circuitRequest(),/disabled/)
  assert.throws(()=>a.client.setupStar(),/disabled/)
  // Untrusted third peer, wrong namespace, wrong pair mapping, or classical
  // key exchange cannot reach the application callback even when dialling TLS.
  const count=received.length
  const invalid=make(config('0',cCert,cPort,[remote('b',bCert.certificate,bPort)]));clients.push(invalid.client);await invalid.client.ready
  const attempted=[]
  for(const override of [{ALPNProtocols:[protocol({...scope,chainId:'wrong'},['a','b'])]},
    {ALPNProtocols:[protocol(scope,['a-other','b'])]}, {ecdhCurve:'X25519'}, {sigalgs:'ecdsa_secp256r1_sha256'}, {key:undefined,cert:undefined}, {key:cCert.key,cert:cCert.certificate}]){
    const socket=tlsConnect({...PQ_TLS_PROFILE,key:aCert.key,cert:aCert.certificate,ca:bCert.certificate,host:'127.0.0.1',port:bPort,servername:'localhost',ALPNProtocols:[protocol(scope,['a','b'])],...override})
    attempted.push(socket);socket.on('error',()=>{});socket.setTimeout(1500,()=>socket.destroy())
    await new Promise(resolve=>socket.once('close',resolve))
  }
  for(const socket of attempted)socket.destroy()
  assert.equal(received.length,count);assert.equal(b.client.connections['0'],undefined);assert.equal(invalid.client.connections.b,undefined)
  assert.equal(b.client.connections.a,peerB) // invalid attempts do not replace authenticated peer
  const pending=peerA.request(Uint8Array.of(9));const rejected=assert.rejects(pending,/closed|disconnected/)
  await wait(()=>received.find(msg=>msg.data[0]===9),'pending request delivered');await b.client.close();await rejected
  await wait(()=>!a.client.getPeer('b'),'old connection removed');await b.client.reinit()
  const next=await wait(()=>a.client.getPeer('b'),'authenticated reconnection');assert.notEqual(next,peerA)
  assert.deepEqual([...await next.request(Uint8Array.of(7,8))],[7,8])
})
