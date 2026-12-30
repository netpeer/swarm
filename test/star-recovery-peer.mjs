// Synthetic fixed routing seed solely for subprocess restart regression.
import PubSub from '@vandeurenglenn/little-pubsub'
import Client from '../exports/client.js'
import {createPqSessionIdentity,createPqSessionProvider} from '../exports/pq-session-provider.js'
const [scopeText,starsText,parentId]=process.argv.slice(2)
const scope=JSON.parse(scopeText),stars=JSON.parse(starsText)
globalThis.pubsub=new PubSub()
const identity=createPqSessionIdentity(new Uint8Array(32).fill(82))
const provider=createPqSessionProvider({identity,allowExperimental:true})
const client=new Client({...scope,peerId:provider.peerId,stars,security:{mode:'required-pq',provider},transport:{kinds:['webrtc'],fallback:{enabled:false,connectTimeoutMs:10000}},retry:{retries:0}})
globalThis.pubsub.subscribe('peer:data',({from,peer,id,data})=>{if(from===parentId&&client.getPeer(from)===peer)void Promise.resolve(peer.send(data,id)).catch(()=>{})})
await client.ready
process.send?.({ready:provider.peerId})
