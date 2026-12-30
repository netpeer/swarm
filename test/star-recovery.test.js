import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {fork} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import PubSub from '@vandeurenglenn/little-pubsub'
import Server from '../exports/server.js'
import Client from '../exports/client.js'
import {createNetwork,PEERNET_APP_ID} from '../exports/namespace.js'
import {createPqSessionIdentity,createPqSessionProvider} from '../exports/pq-session-provider.js'
const scope={network:createNetwork(PEERNET_APP_ID,'star-recovery-regression'),protocolVersion:'recovery-v1',chainId:'synthetic-star-recovery'}
async function until(check,label,ms=20000){const end=Date.now()+ms;while(Date.now()<end){try{if(await check())return}catch{}await delay(100)}throw Error(label)}
const has=(star,id)=>{try{return star.peersFor(scope).has(id)}catch{return false}}
const url=port=>`ws://127.0.0.1:${port}`
async function availablePort(){const s=createServer().listen(0,'127.0.0.1');await once(s,'listening');const port=s.address().port;await new Promise(r=>s.close(r));return port}

// Real native required-PQ sessions over actual local WebRTC data channels.
// Direct connections are still useful while discovery is offline; the same
// clients must register again and accept a fresh peer when the relay returns.
test('Star recovery preserves live direct PQ sessions and rediscovers a fresh peer after prolonged outage',{timeout:90000},async t=>{
 const previous=globalThis.pubsub,bus=new PubSub();globalThis.pubsub=bus
 const clients=[],identities=[];let star=new Server(0);await star.ready;const port=star.address().port
 t.after(async()=>{for(const c of clients)await c.close();await star?.close();for(const id of identities)id.destroy();globalThis.pubsub=previous})
 async function connect(){const identity=createPqSessionIdentity();identities.push(identity);const provider=createPqSessionProvider({identity,allowExperimental:true});const client=new Client({...scope,peerId:provider.peerId,stars:[url(port)],security:{mode:'required-pq',provider},transport:{kinds:['webrtc'],fallback:{enabled:false,connectTimeoutMs:10000}},retry:{retries:0}});clients.push(client);await client.ready;return client}
 const a=await connect(),b=await connect()
 await until(()=>a.getPeer(b.peerId)?.connected&&b.getPeer(a.peerId)?.connected,'direct PQ peers failed to connect')
 const ab=a.getPeer(b.peerId),ba=b.getPeer(a.peerId)
 const echo=({from,peer,id,data})=>{if(from===a.peerId&&b.getPeer(from)===peer)void Promise.resolve(peer.send(data,id)).catch(()=>{})}
 bus.subscribe('peer:data',echo);t.after(()=>bus.unsubscribe('peer:data',echo))
 const exchange=async()=>assert.deepEqual([...await ab.request(Uint8Array.of(17,29,53))],[17,29,53])
 await exchange();await star.close();await delay(6000);await exchange()
 assert.equal(a.getPeer(b.peerId),ab);assert.equal(b.getPeer(a.peerId),ba)
 star=new Server(port);await star.ready
 await until(()=>star.peersFor(scope).has(a.peerId)&&star.peersFor(scope).has(b.peerId),'original peers never re-registered after retry exhaustion')
 assert.equal(a.getPeer(b.peerId),ab);assert.equal(b.getPeer(a.peerId),ba);await exchange()
 const c=await connect()
 await until(()=>c.getPeer(a.peerId)?.connected&&c.getPeer(b.peerId)?.connected,'fresh PQ peer did not discover original peers')
 // A healthy idle session must not be reinitialized by a peer-traffic timeout.
 await delay(41000);assert.equal(a.getPeer(b.peerId),ab);assert.equal(b.getPeer(a.peerId),ba);assert(star.peersFor(scope).has(a.peerId));await exchange()
})

test('reinit tries healthy fallback even with unavailable primary, registers returning primary independently, and stops on close',{timeout:45000},async t=>{
 const primaryPort=await availablePort(),fallback=new Server(0);await fallback.ready
 let primary;const id='fallback-'+Date.now();const c=new Client({...scope,peerId:id,stars:[url(primaryPort),url(fallback.address().port)],transport:{kinds:['webtransport'],fallback:{order:['circuit']}},retry:{retries:0}})
 t.after(async()=>{await c.close();await primary?.close();await fallback.close()})
 await c.ready;assert(fallback.peersFor(scope).has(id))
 await c.reinit();assert(fallback.peersFor(scope).has(id))
 primary=new Server(primaryPort);await primary.ready
 await until(()=>primary.peersFor(scope).has(id),'returning primary was never registered')
 assert(fallback.peersFor(scope).has(id))
 await primary.close();await c.close();primary=new Server(primaryPort);await primary.ready;await delay(3500)
 assert(!has(primary,id),'closed peer unexpectedly re-registered');assert(!has(fallback,id))
})


// A real killed process can retain an apparently connected local WebRTC handle
// until ICE times out. Explicit departure from all live directories must retire
// it before a replacement process with the same routing identity can authenticate.
test('explicit departure retires a stale direct PQ session and permits SIGKILL restart with the same identity',{timeout:90000},async t=>{
 const previous=globalThis.pubsub;globalThis.pubsub=new PubSub()
 const primary=new Server(0),fallback=new Server(0);await Promise.all([primary.ready,fallback.ready])
 const stars=[url(primary.address().port),url(fallback.address().port)]
 const identity=createPqSessionIdentity(new Uint8Array(32).fill(81)),remote=createPqSessionIdentity(new Uint8Array(32).fill(82));const remoteId=remote.peerId;remote.destroy()
 const provider=createPqSessionProvider({identity,allowExperimental:true})
 const client=new Client({...scope,peerId:provider.peerId,stars,security:{mode:'required-pq',provider},transport:{kinds:['webrtc'],fallback:{enabled:false,connectTimeoutMs:10000}},retry:{retries:0}})
 let child;const children=[]
 async function stop(process){if(!process||process.exitCode!==null||process.signalCode!==null)return;const done=once(process,'exit');process.kill('SIGKILL');await done}
 t.after(async()=>{for(const child of children)await stop(child);await client.close();await Promise.all([primary.close(),fallback.close()]);identity.destroy();globalThis.pubsub=previous})
 await client.ready
 async function launch(){const proc=fork(new URL('./star-recovery-peer.mjs',import.meta.url),[JSON.stringify(scope),JSON.stringify(stars),client.peerId],{execArgv:[],stdio:['ignore','pipe','pipe','ipc']});child=proc;children.push(proc);let diagnostics='';for(const stream of [proc.stdout,proc.stderr])stream.on('data',d=>{diagnostics=(diagnostics+String(d)).slice(-4000)});await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('replacement peer startup timeout '+diagnostics)),15000);const finish=(error)=>{clearTimeout(timer);proc.off('exit',exited);proc.off('message',received);error?reject(error):resolve()};const exited=(code,signal)=>finish(Error('replacement peer exited '+code+'/'+signal+' '+diagnostics));const received=value=>{if(value?.ready===remoteId)finish()};proc.once('exit',exited);proc.on('message',received)});return proc}
 const first=await launch()
 await until(()=>client.getPeer(remoteId)?.connected&&has(primary,remoteId)&&has(fallback,remoteId),'initial direct PQ registration failed')
 const initial=client.getPeer(remoteId)
 const exchange=async peer=>assert.deepEqual([...await peer.request(Uint8Array.of(11,37,59))],[11,37,59])
 await exchange(initial)
 // Only one directory loses this peer. Healthy direct traffic and the original
 // handle stay usable via the other live registration, even before re-register.
 primary.peersFor(scope).get(remoteId).connection.close(1000,'Test one Star departure')
 await until(()=>!has(primary,remoteId),'single-Star departure not observed')
 await delay(150);assert(has(fallback,remoteId));assert.equal(client.getPeer(remoteId),initial);await exchange(initial)
 await until(()=>has(primary,remoteId)&&has(fallback,remoteId),'remote peer did not restore its first Star')
 await stop(first)
 await until(()=>!has(primary,remoteId)&&!has(fallback,remoteId),'killed peer not removed from directories')
 await until(()=>!client.getPeer(remoteId),'explicit departure left stale direct connection',5000)
 await launch()
 await until(()=>client.getPeer(remoteId)?.connected&&has(primary,remoteId)&&has(fallback,remoteId),'same routing identity failed to authenticate after process restart')
 const replacement=client.getPeer(remoteId);assert.notEqual(replacement,initial);await exchange(replacement)
 assert.equal(child.exitCode,null);assert.equal(child.signalCode,null)
})
