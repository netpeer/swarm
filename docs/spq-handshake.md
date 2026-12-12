# SPQ/1 — experimental authenticated PQ sessions

**This is a new, unaudited protocol composition, not TLS, Noise or a NIST
session standard. Opt-in is mandatory. Do not activate a public chain or use
this as proof of production security.** FIPS 203/204 specify primitives, not
this handshake. Independent protocol review and interoperability/fault tests
remain required. The Leofcoin activation guard is deliberately unchanged.

## Use and identity

```js
import { createPqSessionIdentity, createPqSessionProvider } from '@netpeer/swarm/pq-session'
const identity = createPqSessionIdentity() // ephemeral host identity by default
const provider = createPqSessionProvider({ identity, allowExperimental: true })
const options = {
  peerId: provider.peerId,
  network: '<stable-app-uuid>:<network-name>', protocolVersion: '1',
  stars: ['wss://star.example'],
  security: { mode: 'required-pq', provider }
}
// Pass options to Swarm. Peernet must use routingId: provider.peerId instead
// of peerId, together with the same security option. Keep its wallet unchanged.
```

Browser consumers use `@netpeer/swarm/browser/pq-session`. A caller-provided
32-byte seed deterministically restores the host identity. Store that seed in
an encrypted host credential store; this module does not persist or log it.
Wallet/validator key derivation and addresses are not altered. Do not pass an
unencrypted wallet seed or a validator private key as host configuration.

The routing ID is `pq-peer1:` followed by lowercase hex SHA-512 of a
length-prefixed domain, `routing-id` label and the 2592-byte ML-DSA-87 public
key. A received key must reproduce the **expected remote routing ID**.
This authenticates key ownership, NOT validator eligibility or authorization.
An attacker can advertise a different identity: applications must decide
which expected identities are authorized. Star is not a trusted key directory.
No legacy routing-ID fallback, TOFU overwrite, certificate import or resumption
is implemented. A provider signer is a trusted local object.

## Encoding and transcript

All network frames are Uint8Array. `pack` encodes each field as a uint32
big-endian byte length followed by bytes. `concat` concatenates without lengths.
The protocol domain is UTF-8 `netpeer:SPQ:experimental:1`; ML-DSA uses FIPS
context UTF-8 `netpeer:SPQ:experimental:1:signature`. The exact suite string is
`ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1`.

The lexicographically smaller routing ID is initiator I, the other responder R.
Binding B is pack(domain, suite, UTF-8 namespaceKey, UTF-8 I, UTF-8 R).
namespaceKey is the existing canonical network/protocolVersion/optional
chainId tuple. Both identities, roles, application scope, suite and protocol
are consequently authenticated. Namespace mismatch fails; no negotiation or
downgrade path exists in SPQ/1.

Each handshake begins with ASCII `SPQ1` and a one-byte message type:

1. I sends ClientHello C: type 1, fresh 32-byte nonce, ML-DSA public key,
   fresh ephemeral ML-KEM-1024 public key (1568 bytes), signature (4627 bytes).
   Sign pack(B, UTF-8 `client`, unsigned C).
2. R validates the ID/key/signature before encapsulation. It sends ServerHello
   S: type 2, fresh 32-byte nonce, its ML-DSA public key, ML-KEM ciphertext
   (1568 bytes), signature. Sign pack(B, UTF-8 `server`, full C, unsigned S).
3. I validates R, decapsulates, then sends type 3 and a 64-byte client Finished.
4. R verifies client Finished and sends type 4 and a 64-byte server Finished.
   R becomes ready after emitting it; I becomes ready only after verifying it.

Every field has an exact length. Both hellos are 8824 bytes. No trailing data,
alternate signature encoding, repeated hello, reflection, resumed handshake
or unexpected state transition is accepted. A replayed ClientHello may cause
a fresh bounded response but cannot authenticate without fresh confirmation.

T = SHA-512(pack(B, full C, full S)). HKDF-SHA512(sharedSecret, salt=T,
info=pack(domain, UTF-8 `traffic-and-finished`), length=128) yields four
32-byte values: I traffic key, R traffic key, I Finished key, R Finished key.
Finished(role) = HMAC-SHA512(roleKey, pack(B, T, one-byte message type)).
Ephemeral decapsulation material/shared secrets and derivation buffers are
best-effort zeroed after derivation, Finished keys after confirmation. AES
CryptoKeys are non-extractable; destroy drops references. JavaScript/runtime
and WebCrypto cannot guarantee complete secret erasure. No classical key
exchange or signature fallback is present. Post-compromise security and
application-layer identity rotation are not provided.

## Traffic records

Each direction has a separate AES-256-GCM key and strict uint64 big-endian
sequence starting at zero. Wire record = 8-byte sequence + ciphertext/tag.
Nonce = three zero bytes + direction byte (I=0/R=1) + sequence.
AAD = pack(B, T, direction byte, UTF-8 message ID, sequence bytes).
The tag is 128 bits. Peer role, message ID, namespace, transcript and order
are therefore authenticated. Duplicates, skipped/out-of-order sequences,
tampering and wrong IDs close the session. A sender consumes a sequence even
on encryption/send failure; it must never retry with the old nonce.

Maximum plaintext is 8 MiB. Per direction, at most 2^20 records and 1 GiB
plaintext are allowed before reconnecting with a fresh handshake; no in-place
rekey or automatic plaintext fallback exists. The surrounding gate serializes
traffic, bounds queues, rejects unexpected handshakes and times out startup.
Raw provider callers must also serialize calls and enforce a startup deadline.
Underlying discovery/TLS/DTLS metadata and traffic sizes/timing remain visible.

## Evidence and remaining gates

GitHub Actions runs real native/native and native/browser-**bundle** provider
handshakes, bidirectional encryption, tampering, namespace/key substitution,
message-ID binding, replay, reordering, fresh reconnect keys and gate dispatch.
CI also runs a real Chrome/native provider exchange through a bounded binary
HTTP fixture, including browser WebCrypto encryption/decryption. This is not
an independent implementation, a Swarm WebRTC/relay transport test,
a cryptographic proof, or a protocol audit. The native/browser transport matrix,
malicious relay, load/partition/recovery testing and independent review remain
necessary before deployment. Tests are not executed locally for this work.

Primitive references: [NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final),
[NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final),
[pinned Noble usage/API](https://github.com/paulmillr/noble-post-quantum/tree/0.7.1).
