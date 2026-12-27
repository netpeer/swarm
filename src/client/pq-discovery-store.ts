/** Native private replay-watermark store. Atomic CAS by per-peer exclusive
 * lock, synced temporary file and atomic rename. Never delete or evict expired
 * leases/revocations. Requires a dedicated trusted local filesystem root; it
 * cannot detect malicious filesystem rollback or backup deletion. A stale lock
 * after a process crash is a fail-closed administrative recovery condition. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { AtomicPqDiscoveryStore, PqDiscoveryState } from './pq-discovery.js'

const MAX_FILE_BYTES=96*1024
const isError=(error:unknown,code:string)=>error instanceof Error&&(error as NodeJS.ErrnoException).code===code
function validateKey(scope:string,peerId:string){
  if(typeof scope!=='string'||scope.length>1024||!scope||typeof peerId!=='string'||!/^pq-peer-[A-Za-z0-9_-]{86}(?![\s\S])/.test(peerId))throw new Error('Invalid PQ discovery storage scope/identity')
}
function validateState(value:unknown):PqDiscoveryState {
  const state=value as PqDiscoveryState
  if(!state||typeof state!=='object'||Array.isArray(state)||Object.keys(state).length!==2||
    typeof state.token!=='string'||state.token.length>65536||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+(?![\s\S])/.test(state.token)||
    !Array.isArray(state.retiredPins)||state.retiredPins.length>256||state.retiredPins.some(pin=>typeof pin!=='string'||!/^[-_A-Za-z0-9]{86}(?![\s\S])/.test(pin))||new Set(state.retiredPins).size!==state.retiredPins.length)
    throw new Error('Invalid persisted PQ discovery state')
  return {token:state.token,retiredPins:[...state.retiredPins]}
}
function validatePrivateFile(stat:{mode:number;uid:number;isFile:()=>boolean},directory=false){
  if((stat.mode&0o077)!==0||(typeof process.getuid==='function'&&stat.uid!==process.getuid())||(!directory&&!stat.isFile()))
    throw new Error('PQ discovery watermark storage must be private and owner-controlled')
}
async function syncDirectory(root:string){
  const file=await open(root,constants.O_RDONLY|constants.O_DIRECTORY)
  try{await file.sync()}finally{await file.close()}
}

export class FilePqDiscoveryStore implements AtomicPqDiscoveryStore {
  #root:string
  private constructor(root:string){this.#root=root}
  static async open(root:string){
    if(typeof root!=='string'||!isAbsolute(root))throw new Error('Explicit absolute private discovery store directory required')
    if(typeof constants.O_NOFOLLOW!=='number'||typeof constants.O_DIRECTORY!=='number')throw new Error('Private discovery storage requires no-follow and directory-sync support')
    await mkdir(root,{mode:0o700,recursive:true})
    const stat=await lstat(root)
    if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Invalid PQ discovery store directory')
    validatePrivateFile(stat,true)
    return new FilePqDiscoveryStore(await realpath(root))
  }
  #file(scope:string,peerId:string){
    validateKey(scope,peerId)
    return join(this.#root,`${createHash('sha512').update(JSON.stringify([scope,peerId])).digest('hex')}.json`)
  }
  async read(scope:string,peerId:string):Promise<PqDiscoveryState|undefined>{
    const path=this.#file(scope,peerId)
    let file:FileHandle
    try{file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)}catch(error){if(isError(error,'ENOENT'))return undefined;throw error}
    try{
      const stat=await file.stat();validatePrivateFile(stat)
      if(stat.size>MAX_FILE_BYTES||stat.size<1)throw new Error('Invalid PQ discovery state file size')
      const bytes=await file.readFile()
      if(bytes.length>MAX_FILE_BYTES)throw new Error('Invalid PQ discovery state file size')
      const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
      if(!value||typeof value!=='object'||Object.keys(value).length!==4||value.scope!==scope||value.peerId!==peerId)throw new Error('Foreign PQ discovery state file')
      return validateState({token:value.token,retiredPins:value.retiredPins})
    }finally{await file.close()}
  }
  async compareAndSet(scope:string,peerId:string,expectedToken:string|undefined,next:PqDiscoveryState):Promise<boolean>{
    const path=this.#file(scope,peerId),lockPath=`${path}.lock`,state=validateState(next)
    const bytes=Buffer.from(JSON.stringify({scope,peerId,...state}),'utf8')
    if(bytes.length>MAX_FILE_BYTES)throw new Error('PQ discovery state file too large')
    let lock:FileHandle
    try{lock=await open(lockPath,'wx',0o600)}catch(error){if(isError(error,'EEXIST'))return false;throw error}
    const locked=await lock.stat()
    let temp:string|undefined
    try{
      // Make lock ownership durable before a possible record commit; a crash
      // can leave a stale lock, which must not be silently broken by a writer.
      await lock.sync();await syncDirectory(this.#root)
      const current=await this.read(scope,peerId)
      if(current?.token!==expectedToken)return false
      temp=`${path}.${randomUUID()}.tmp`
      const file=await open(temp,'wx',0o600)
      try{await file.writeFile(bytes);await file.sync()}finally{await file.close()}
      await rename(temp,path);temp=undefined
      await syncDirectory(this.#root)
      return true
    }finally{
      try{if(temp)await unlink(temp).catch(error=>{if(!isError(error,'ENOENT'))throw error})}
      finally{
        await lock.close()
        const current=await lstat(lockPath)
        if(current.dev!==locked.dev||current.ino!==locked.ino)throw new Error('Lost PQ discovery watermark lock ownership')
        await unlink(lockPath);await syncDirectory(this.#root)
      }
    }
  }
}
