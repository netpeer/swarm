import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {once} from 'node:events'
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
