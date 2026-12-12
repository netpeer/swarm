import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPqSessionIdentity, createPqSessionProvider } from '../exports/pq-session-provider.js'
import { createNetwork, PEERNET_APP_ID } from '../exports/namespace.js'

test('real Chrome and native provider authenticate and exchange binary encrypted records', {
  skip: !process.env.CHROME_BIN, timeout: 90000
}, async t => {
  const identity = createPqSessionIdentity(new Uint8Array(32).fill(7))
  const browserIdentity = createPqSessionIdentity(new Uint8Array(32).fill(8))
  const remoteId = browserIdentity.peerId; browserIdentity.destroy()
  const provider = createPqSessionProvider({ identity, allowExperimental: true })
  const namespace = { network: createNetwork(PEERNET_APP_ID, 'pq-browser'), protocolVersion: '1' }
  const outgoing = []
  const session = provider.create({ localPeerId: provider.peerId, remotePeerId: remoteId, namespace,
    sendHandshake: frame => outgoing.push(frame.slice()) })
  t.after(() => { session.destroy(); identity.destroy() })
  const root = fileURLToPath(new URL('../exports/browser/', import.meta.url))
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname
      if (path === '/') return res.end('<title>SPQ browser fixture</title>')
      if (path === '/first') return res.end(outgoing.shift() ?? new Uint8Array())
      if (path === '/handshake' || path === '/record') {
        const chunks = []; let size = 0
        for await (const chunk of req) { size += chunk.length; if (size > 10000) throw new Error('Oversized fixture input'); chunks.push(chunk) }
        const data = new Uint8Array(Buffer.concat(chunks))
        if (path === '/handshake') {
          await session.receiveHandshake(data)
          return res.end(outgoing.shift() ?? new Uint8Array())
        }
        await session.ready
        assert.deepEqual(await session.open(data, 'browser-request'), Uint8Array.of(4, 8, 15, 16))
        return res.end(await session.seal(Uint8Array.of(23, 42), 'native-response'))
      }
      const file = resolve(root, path.slice(1))
      if (!file.startsWith(resolve(root) + sep)) return res.writeHead(403).end()
      res.setHeader('content-type', 'text/javascript'); res.end(await readFile(file))
    } catch (error) { res.writeHead(500).end(error.message) }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await session.start()
  const profile = await mkdtemp(join(tmpdir(), 'swarm-pq-chrome-'))
  const chrome = spawn(process.env.CHROME_BIN, [
    ...(process.env.PQ_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-crash-reporter',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { env: { ...process.env, TMPDIR: profile }, stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = new Promise(resolve => chrome.once('close', resolve))
  t.after(async () => { if (chrome.exitCode === null) chrome.kill(); await closed; await rm(profile, { recursive: true, force: true, maxRetries: 5 }) })
  const endpoint = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${output}`)), 45000)
    chrome.once('error', error => { clearTimeout(timer); reject(error) })
    chrome.once('close', () => { clearTimeout(timer); reject(new Error(`Chrome exited: ${output}`)) })
    chrome.stderr.on('data', chunk => {
      output = (output + chunk).slice(-8192)
      const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
  })
  const base = endpoint.replace('ws:', 'http:').split('/devtools/')[0]
  const targets = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(10000) })).json()
  const socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
  await once(socket, 'open'); t.after(() => socket.close())
  let next = 0; const pending = new Map()
  socket.onmessage = event => {
    const packet = JSON.parse(event.data), item = pending.get(packet.id)
    if (!item) return
    pending.delete(packet.id); clearTimeout(item.timer)
    packet.error ? item.reject(new Error(packet.error.message)) : item.resolve(packet.result)
  }
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next, timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, 20000)
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }))
  })
  const origin = `http://localhost:${server.address().port}`
  await call('Page.navigate', { url: origin })
  await new Promise(resolve => setTimeout(resolve, 300))
  const result = await call('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
    const { createPqSessionIdentity, createPqSessionProvider } = await import('/pq-session-provider.js')
    const identity = createPqSessionIdentity(new Uint8Array(32).fill(8))
    const provider = createPqSessionProvider({ identity, allowExperimental: true }), outgoing = []
    const session = provider.create({ localPeerId: provider.peerId, remotePeerId: ${JSON.stringify(provider.peerId)},
      namespace: ${JSON.stringify(namespace)}, sendHandshake: frame => outgoing.push(frame.slice()) })
    try {
      await session.start()
      const first = new Uint8Array(await (await fetch('/first')).arrayBuffer())
      if (first.length) await session.receiveHandshake(first)
      let turns = 0
      while (outgoing.length) {
        if (++turns > 4) throw new Error('Unbounded handshake')
        const response = await fetch('/handshake', { method: 'POST', body: outgoing.shift() })
        if (!response.ok) throw new Error(await response.text())
        const frame = new Uint8Array(await response.arrayBuffer())
        if (frame.length) await session.receiveHandshake(frame)
      }
      const binding = await session.ready
      const response = await fetch('/record', { method: 'POST', body: await session.seal(Uint8Array.of(4,8,15,16), 'browser-request') })
      if (!response.ok) throw new Error(await response.text())
      return { peerId: binding.peerId, plain: Array.from(await session.open(new Uint8Array(await response.arrayBuffer()), 'native-response')) }
    } finally { session.destroy(); identity.destroy() }
  })()` })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
  assert.deepEqual(result.result.value, { peerId: provider.peerId, plain: [23, 42] })
})
