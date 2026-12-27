# Experimental private pinned native PQ TLS client

Use `@netpeer/swarm/pq-tls` only with a trusted, explicitly provisioned
loopback peer list. This Node-only subpath has no Star discovery, browser
transport, relay or classical fallback; the legacy client rejects attempts to
select it. It is not a public-network transport or a mainnet readiness claim.

```js
import Client from '@netpeer/swarm/pq-tls'
const client = new Client({
  peerId: 'peer-a', network: applicationNetwork, protocolVersion: '1',
  chainId: validatedChainId, stars: [],
  transport: { kind: 'pq-tls', pqTls: {
    identity: { certificate: localCertificatePem, key: localPrivateKeyPem },
    listen: { host: '127.0.0.1', port: 19001 },
    peers: [{peerId:'peer-b', host:'127.0.0.1', port:19002,
      servername:'localhost', certificate: trustedPeerCertificatePem}]
  }}
})
await client.ready
```

Provision self-signed ML-DSA-87 **end-entity** certificates and their exact
public DER pins out of band (never from an unauthenticated discovery
announcement). Give every self-signed peer certificate a unique subject (e.g.
its configured peer label, with the expected host in SAN); duplicate subjects
make OpenSSL's trust-store lookup ambiguous and are rejected at preflight. No private key is derived from or substitutes for a wallet key.
The private key must match the pinned local certificate. Keep certificate and
key input private at the caller; this module does not read key files itself.
The profile requires TLS 1.3, the single RFC 10024 group
`SecP384r1MLKEM1024`, `mldsa87`, `TLS_AES_256_GCM_SHA384`, mutual certificate
verification and exact peer pin. The TLS ALPN binds the canonical network,
protocol/chain ID and ordered peer IDs to the standard TLS handshake. Neither
TOFU nor session-ticket resumption is used. Each pair selects one dialer
lexicographically. Only after TLS and pin verification does a peer become
visible to the application. Frames are length-bounded binary payloads; request
IDs are allocated freshly and correlated only in that authenticated connection.
No arbitrary remote frame ID is dispatched as a local event name.

For the additional private signed-lease admission mode, pass an independently
configured `PqDiscoveryDirectory` for the same namespace as the second
constructor argument; require `Client.pqLeaseAdmissionVersion === 1`.
The explicit pin and loopback endpoint must also be authorized by its current
signed lease. The native transport checks before dialing, after handshake,
before each application frame and periodically while idle. Expiry, revocation,
trust removal and pin/endpoint replacement close the old session; no fallback.
Do not pass the directory over a transport or derive it from a peer. This mode
does not enable public addresses, DNS resolution or automatic peer discovery.
The original out-of-band static private test mode remains explicit.

`npm run test:pq-tls` generates disposable synthetic certificates using an
OpenSSL CLI with ML-DSA support and tests real loopback sockets, large frames,
rejection and reconnection. Verified on Node 26.2/OpenSSL 3.5.6. An unsupported
TLS version, key or signature algorithm fails closed. Native TLS is promising,
but public peer key provisioning/rotation, NAT, discovery, denial-of-service
resilience, browser end-to-end cryptography and independent review remain
separate launch requirements.
