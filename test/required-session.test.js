import assert from 'node:assert/strict'
import test from 'node:test'
import { RequiredSession, assertRequiredSecurity, HANDSHAKE_ID, PQ_SESSION_SUITE } from '../exports/required-session.js'
import { SessionFrames } from '../exports/session-frames.js'
import Client from '../exports/client.js'
import { EventEmitter } from 'node:events'
import { normalizeNamespace, createNetwork, PEERNET_APP_ID } from '../exports/namespace.js'

const namespace = normalizeNamespace({ network: createNetwork(PEERNET_APP_ID, 'test'), protocolVersion: '1' })
const tick = () => new Promise(resolve => setImmediate(resolve))
// Deliberately fake protocol provider: tests the boundary, NOT cryptography.
function fixture(override = {}) {
  const failures = [], sent = [], opened = [], destroyed = []
  const config = { mode: 'required-pq', provider: { suite: PQ_SESSION_SUITE, create(context) {
    return { ready: Promise.resolve({ peerId: 'remote', namespace, suite: PQ_SESSION_SUITE }),
      start() {}, receiveHandshake() {},
      async seal(data, id) { sent.push(id); return Uint8Array.of(42, ...data) },
      async open(data, id) { if (data[0] !== 42) throw new Error('not authenticated'); opened.push(id); return data.slice(1) },
      destroy() { destroyed.push(true) }, ...override }
  } } }
  const gate = new RequiredSession(config, 'local', 'remote', namespace, () => {}, error => failures.push(error), 50)
  return { gate, config, failures, sent, opened, destroyed }
}
test('required configuration cannot silently select legacy security', () => {
  for (const value of [null, {}, { mode: 'optional' }, { mode: 'required-pq', provider: { suite: 'classic' } }])
    assert.throws(() => assertRequiredSecurity(value), /missing or unsupported/)
  assert.throws(() => new Client({ peerId: 'local', ...namespace, stars: [], security: {} }), /missing or unsupported/)
})
test('application data is authenticated before delivery and IDs reach the provider', async () => {
  const { gate, sent, opened, failures } = fixture()
  await gate.start()
  let wire, plain
  await gate.send(Uint8Array.of(1, 2), 'request', frame => { wire = frame })
  assert.deepEqual(wire, Uint8Array.of(42, 1, 2))
  gate.receive(wire, 'request', data => { plain = data })
  await tick()
  assert.deepEqual(plain, Uint8Array.of(1, 2))
  assert.deepEqual(sent, ['request']); assert.deepEqual(opened, ['request'])
  assert.deepEqual(failures, [])
  await assert.rejects(gate.send(Uint8Array.of(1), HANDSHAKE_ID, () => {}), /reserved/)
  gate.destroy()
})
test('wrong peer or namespace cannot authenticate', async () => {
  for (const binding of [{ peerId: 'substitute', namespace, suite: PQ_SESSION_SUITE },
    { peerId: 'remote', namespace: { ...namespace, protocolVersion: 'wrong' }, suite: PQ_SESSION_SUITE }]) {
    const { gate } = fixture({ ready: Promise.resolve(binding) })
    await assert.rejects(gate.start(), /binding mismatch|closed/)
    assert.equal(gate.authenticated, false)
  }
})
test('plaintext, oversized data and unauthenticated traffic fail closed', async () => {
  const first = fixture()
  first.gate.receive(Uint8Array.of(1), 'app', () => assert.fail('plaintext delivered'))
  await tick(); assert.equal(first.gate.authenticated, false); assert.equal(first.failures.length, 1)
  const second = fixture(); await second.gate.start()
  second.gate.receive(Uint8Array.of(0, 1), 'app', () => assert.fail('tampered payload delivered'))
  await tick(); assert.equal(second.gate.authenticated, false)
  const third = fixture(); await third.gate.start()
  await assert.rejects(third.gate.send(new Uint8Array(16 * 1024 * 1024 + 1), 'app', () => {}), /oversized/)
  third.gate.destroy()
})
test('authentication timeout rejects startup rather than retaining a live session', async () => {
  const { gate, destroyed } = fixture({ ready: new Promise(() => {}) })
  await assert.rejects(gate.start(), /closed/)
  assert.equal(gate.authenticated, false); assert.equal(destroyed.length, 1)
})

test('duplicate transport-connect notifications start the protocol only once', async () => {
  let starts = 0
  const { gate } = fixture({ start() { starts++ } })
  await Promise.all([gate.start(), gate.start()])
  assert.equal(starts, 1)
  gate.destroy()
})
test('secure framing rejects JSON, truncated or oversized frames before allocating assemblies', () => {
  const frames = new SessionFrames(() => assert.fail('unexpected timeout'))
  for (const input of ['{}', {}, new Uint8Array(4), new Uint8Array(70000), new Uint8Array(32)])
    assert.throws(() => frames.receive(input), /Invalid/)
  frames.destroy()
})

test('WebRTC and relay connection access stays hidden until session authentication', async () => {
  for (const kind of ['webrtc', 'webtransport']) {
    let raw
    const config = { mode: 'required-pq', provider: { suite: PQ_SESSION_SUITE } }
    let resolveBinding
    config.provider.create = () => ({ ready: new Promise(resolve => { resolveBinding = resolve }),
      start() {}, receiveHandshake() {}, seal: async data => Uint8Array.of(42, ...data),
      open: async data => data.slice(1), destroy() {} })
    const client = new Client({ peerId: 'local', ...namespace, stars: [], security: config,
      transport: { kind }, testHooks: { skipInit: true, allowConnectWithoutStar: true, createPeer() {
        raw = new EventEmitter()
        Object.assign(raw, { peerId: 'remote', initiator: true, connected: true, channelName: kind,
          signal() {}, send(data) { raw.lastSent = data }, request: async () => Uint8Array.of(1),
          destroy() { raw.connected = false; raw.emit('close') } })
        return raw
      } } })
    try {
      if (kind === 'webtransport') client.connectWebTransport('remote', 'https://relay.invalid')
      else client.connect('remote', 'test')
      raw.emit('connect'); await tick()
      assert.equal(client.getPeer('remote'), undefined)
      resolveBinding({ peerId: 'remote', namespace, suite: PQ_SESSION_SUITE }); await tick()
      assert.ok(client.getPeer('remote'))
      client.getPeer('remote').send(Uint8Array.of(7), 'id'); await tick()
      assert.deepEqual(raw.lastSent, Uint8Array.of(42, 7))
      assert.throws(() => client.onCircuit('plaintext-app', () => {}), /forbidden/)
      await assert.rejects(client.circuitRequest('remote', 'plaintext-app'), /forbidden/)
    } finally { await client.close() }
  }
})
