import assert from 'node:assert/strict'
import test from 'node:test'
import { createPqSessionIdentity, createPqSessionProvider, pqRoutingId } from '../exports/pq-session-provider.js'
import * as browser from '../exports/browser/pq-session-provider.js'
import { RequiredSession } from '../exports/required-session.js'
import { createNetwork, PEERNET_APP_ID } from '../exports/namespace.js'

const namespace = { network: createNetwork(PEERNET_APP_ID, 'pq-test'), protocolVersion: '1' }
const tick = () => new Promise(resolve => setImmediate(resolve))
async function bounded(promise, label) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), 1500)
  })]) } finally { clearTimeout(timer) }
}
const identities = [createPqSessionIdentity(new Uint8Array(32).fill(1)), createPqSessionIdentity(new Uint8Array(32).fill(2))]
test.after(() => identities.forEach(identity => identity.destroy()))

async function pair({ other = createPqSessionProvider, otherNamespace = namespace } = {}) {
  const providers = [createPqSessionProvider({ identity: identities[0], allowExperimental: true }),
    other({ identity: identities[1], allowExperimental: true })]
  const queue = [], history = []
  const sessions = providers.map((provider, index) => provider.create({
    localPeerId: provider.peerId, remotePeerId: providers[1 - index].peerId,
    namespace: index ? otherNamespace : namespace,
    sendHandshake: data => { assert.ok(data instanceof Uint8Array); queue.push({ from: index, data: data.slice() }) }
  }))
  sessions.forEach(session => session.ready.catch(() => {}))
  await Promise.all(sessions.map(session => session.start()))
  async function pump(edit = frame => frame) {
    let turns = 0
    while (queue.length) {
      assert.ok(++turns <= 8, 'handshake must be bounded')
      const { from, data } = queue.shift(); history.push(data.slice())
      await sessions[1 - from].receiveHandshake(edit(data.slice(), from))
    }
  }
  return { sessions, providers, history, queue, pump, destroy: () => sessions.forEach(session => session.destroy()) }
}

test('routing identities recover deterministically and require explicit experimental opt-in', () => {
  const recovered = createPqSessionIdentity(new Uint8Array(32).fill(1))
  assert.equal(recovered.peerId, identities[0].peerId)
  assert.equal(pqRoutingId(recovered.publicKey), recovered.peerId)
  assert.throws(() => createPqSessionProvider({ identity: recovered }), /explicit opt-in/)
  const provider = createPqSessionProvider({ identity: recovered, allowExperimental: true })
  assert.throws(() => provider.create({ localPeerId: 'legacy-id', remotePeerId: identities[1].peerId, namespace, sendHandshake() {} }), /self-certifying/)
  recovered.destroy(); assert.throws(() => recovered.sign(Uint8Array.of(1)), /destroyed/)
})

for (const [label, other] of [['native', createPqSessionProvider], ['browser bundle', browser.createPqSessionProvider]]) {
  test(`real ML-KEM/ML-DSA handshake and bidirectional AES traffic: ${label}`, async () => {
    const peers = await pair({ other })
    try {
      await peers.pump()
      const bindings = await Promise.all(peers.sessions.map(session => session.ready))
      assert.equal(peers.history.length, 4)
      assert.equal(bindings[0].peerId, peers.providers[1].peerId)
      for (const index of [0, 1]) {
        const plain = Uint8Array.of(4, 8, 15, 16, 23, 42)
        const encrypted = await peers.sessions[index].seal(plain, 'request-id')
        assert.notDeepEqual(encrypted, plain)
        assert.deepEqual(await peers.sessions[1 - index].open(encrypted, 'request-id'), plain)
      }
    } finally { peers.destroy() }
  })
}

test('a tampered hello or mismatched namespace cannot complete authentication', async () => {
  for (const options of [{}, { otherNamespace: { ...namespace, chainId: 'different-chain' } }]) {
    const peers = await pair(options)
    try {
      await assert.rejects(peers.pump(data => {
        if (!options.otherNamespace) data[data.length - 1] ^= 1
        return data
      }), /authentication failed/)
    } finally { peers.destroy() }
  }
})

test('changed message IDs, ciphertext tampering, replay and record reordering fail closed', async () => {
  for (const attack of ['id', 'ciphertext', 'replay', 'order']) {
    const peers = await pair()
    try {
      await peers.pump(); await Promise.all(peers.sessions.map(session => session.ready))
      const frame = await peers.sessions[0].seal(Uint8Array.of(7), 'id')
      if (attack === 'replay') await peers.sessions[1].open(frame, 'id')
      if (attack === 'ciphertext') frame[frame.length - 1] ^= 1
      if (attack === 'order') new DataView(frame.buffer).setBigUint64(0, 1n)
      await assert.rejects(peers.sessions[1].open(frame, attack === 'id' ? 'substituted' : 'id'))
      await assert.rejects(peers.sessions[1].seal(Uint8Array.of(1), 'id'), /not ready/)
    } finally { peers.destroy() }
  }
})

test('key substitution and either forged Finished confirmation reject the handshake', async () => {
  for (const attack of ['key', 3, 4]) {
    const peers = await pair()
    try {
      await assert.rejects(peers.pump(data => {
        if (attack === 'key' && data[4] === 1) data[37] ^= 1
        if (data[4] === attack) data[data.length - 1] ^= 1
        return data
      }), /authentication failed|key confirmation/)
    } finally { peers.destroy() }
  }
})

test('session replacement changes traffic keys and refuses old handshake/record replay', async () => {
  const first = await pair(), second = await pair()
  try {
    await first.pump(); await second.pump()
    await Promise.all([...first.sessions, ...second.sessions].map(session => session.ready))
    const a = await first.sessions[0].seal(Uint8Array.of(1), 'id')
    const b = await second.sessions[0].seal(Uint8Array.of(1), 'id')
    assert.notDeepEqual(a, b)
    await assert.rejects(second.sessions[1].open(a, 'id'))
    await assert.rejects(first.sessions[1].receiveHandshake(first.history[0]), /Unexpected|replayed/)
  } finally { first.destroy(); second.destroy() }
})

test('real providers complete through the required gate, including coalesced finished/data delivery', async () => {
  const providers = identities.map(identity => createPqSessionProvider({ identity, allowExperimental: true }))
  const wire = [], errors = [], delivered = []
  let coalescedReceived
  const coalescedReceipt = new Promise(resolve => { coalescedReceived = resolve })
  const gates = providers.map((provider, index) => new RequiredSession({ mode: 'required-pq', provider },
    provider.peerId, providers[1 - index].peerId, namespace,
    (data, id) => wire.push({ from: index, data: data.slice(), id }), error => errors.push(error), 5000))
  const starting = gates.map(gate => gate.start())
  let coalesced = false
  try {
    // Transport feeds are binary and ordered; dispatch work may be asynchronous.
    const deadline = Date.now() + 4500
    while (Date.now() < deadline && !gates.every(gate => gate.authenticated)) {
      while (wire.length) {
        const frame = wire.shift()
        gates[1 - frame.from].receive(frame.data, frame.id, data => { delivered.push(data); coalescedReceived() })
      }
      await tick()
      if (!coalesced && gates.some(gate => gate.authenticated) && !gates.every(gate => gate.authenticated)) {
        const index = gates.findIndex(gate => gate.authenticated)
        await gates[index].send(Uint8Array.of(9), 'coalesced', data => {
          wire.push({ from: index, data: data.slice(), id: 'coalesced' })
        })
        coalesced = true
      }
    }
    await Promise.all(starting)
    await bounded(coalescedReceipt, 'Coalesced record receipt')
    let received
    const receipt = new Promise(resolve => { received = resolve })
    await gates[0].send(Uint8Array.of(3), 'request', data => {
      gates[1].receive(data, 'request', plain => { delivered.push(plain); received() })
    })
    await bounded(receipt, 'Decrypted application receipt')
    assert.equal(coalesced, true)
    assert.deepEqual(delivered, [Uint8Array.of(9), Uint8Array.of(3)])
    assert.deepEqual(errors, [])
  } finally { gates.forEach(gate => gate.destroy()) }
})
