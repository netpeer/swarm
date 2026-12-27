# Experimental post-quantum discovery trust boundary (Node only)

This offline directory verifies signed discovery metadata and can provision
the existing private native PQ TLS adapter from admitted certificates. It is
not a public discovery service, a network admission contract, an automatically
dialling client, an audited protocol, or a mainnet launch authorization.
The default discovery/relay/WebRTC paths are not upgraded by this module.

## Identity, trust and profile

* Compact JWS ([RFC 7515](https://datatracker.ietf.org/doc/html/rfc7515))
  carries a pure ML-DSA-87 signature and public-only AKP JWK
  ([RFC 9964](https://datatracker.ietf.org/doc/html/rfc9964)). The protected
  header accepts only the versioned discovery type, fixed algorithm and
  thumbprint key ID; the application further restricts the JSON serialization
  to one canonical encoding, rejecting extra/duplicate fields, alternative
  algorithms and noncanonical base64url.
* The routing peer ID is derived from the SHA-512 JWK thumbprint, with its
  thumbprint URI as the protected key ID ([RFC 7638](https://datatracker.ietf.org/doc/html/rfc7638),
  [RFC 9278](https://datatracker.ietf.org/doc/html/rfc9278)). The signed
  payload includes the exact validated chain ID, network and protocol version.
  Possessing any self-certified key is not proof of chain membership.
  An explicit trusted routing-identity policy must admit each peer, and a
  separate policy must authorize its endpoint. The signed claim is not proof
  of endpoint ownership or current TLS private-key possession.
* A lease binds one canonical endpoint, expected DNS SAN, the fixed native
  pinned PQ TLS profile, exact DER leaf certificate and SHA-512 certificate
  pin to that identity. The self-signed CA:false ML-DSA-87 transport leaf
  has a distinct key, a subject consisting of the 64-character SHA-384
  identity JWK thumbprint (for unambiguous trust anchors), and an exact DNS
  SAN (no subject or wildcard fallback). The certificate must cover the
  lease and can live at most seven days. The native TLS implementation
  still verifies actual possession using mutual TLS 1.3, the
  SecP384r1MLKEM1024 group, ML-DSA-87 certificates and signature scheme,
  AES-256-GCM and pair/namespace-bound ALPN. Discovery verification does
  not replace any of those checks.

## Replay prevention and lifecycle

A positive, monotonic unsigned 64-bit sequence and signed issuance time are
required. Each lease lasts at most 600 seconds with at most 30 seconds of
future clock skew. A higher sequence cannot move issuance backwards.
Expired leases and superseded certificates are not accepted as active.
Pin rotation retires the previous certificate permanently; a signed
revocation is terminal for that routing identity. A replacement routing
identity needs separate trusted enrollment. The 256 retired pin limit
fails closed; it is not an eviction window.

The directory requires a durable atomic compare-and-set store of the exact
previous signed token and its complete retired-pin history, scoped to the
chain and routing identity. The native file implementation requires an
absolute owner-controlled private local filesystem directory, no-follow
file support and directory sync; it syncs a temporary file before atomic
rename and syncs the directory. Separate processes use exclusive per-peer
locks. A stale lock fails closed and needs administrative recovery after
checking the durable record. Corrupt state is not treated as absent.
Expired/revoked watermarks must never be evicted. The filesystem, clock,
policy and backups are trusted; this does not defend against an attacker
who can roll back/delete the directory or control its ancestors. Recovery
must preserve or independently restore verified watermarks and must not
silently reset them. A signed old lease can otherwise be replayed to a
fresh directory within its valid interval.

## Before public discovery can be enabled

A public rendezvous/Star or DNS service could distribute bounded opaque
JWS tokens but must not be trusted as an identity registry. First design
and review the authoritative finalized-chain registration/admission mapping,
operator enrollment and replacement/revocation policy, state capacity,
rate limits and abuse/Sybil budgets. The current directory takes that trusted
mapping as caller policy; it does not implement it.

At the future dial boundary, authorize actual resolved destinations, not
just the advertised hostname (DNS rebinding, SSRF, private destinations,
address changes). Authenticate both peers by the same strict native TLS
profile, exact currently admitted certificate and chain/pair-bound ALPN.
The native private client now supports an explicit trusted directory as a
second constructor argument (`pqLeaseAdmissionVersion === 1`). The directory
must match the complete configured namespace. The client checks the exact
current certificate and configured endpoint before dialing, after native
mutual TLS authentication and before dispatching or sending each frame.
It never uses a discovery record to choose a new destination automatically.
Fresh reads are serialized and bounded; failed/timed-out authorization closes
the connection, and even idle sessions are checked every 500 ms. Revocation,
expiry, trusted-policy removal, endpoint change or pin rotation invalidates
the old session. A same-pin, same-endpoint lease renewal can continue.
No stale static pin is used as fallback in this mode. This is a private
loopback integration, not an authoritative public admission registry; changes
in distributed policy still need consistent trusted delivery, rollback
protection, bounded resource policy and independent review.

Real loopback tests use separate durable file directory instances, admit
synthetic signed leases, exchange encrypted frames, invalidate live traffic
and prevent reconnection. These tests do not start a public listener or
establish open network membership/discovery.

## Browser boundary

Browser transport stays disabled for the required PQ profile. Native Node
TLS APIs are not portable browser APIs. The WebRTC certificate generation
requirements are classical RSA/ECDSA
([W3C WebRTC](https://www.w3.org/TR/2023/REC-webrtc-20230306/#dom-rtcpeerconnection-generatecertificate));
there is no portable browser API to enforce and verify this complete PQ
mutual DTLS/TLS profile. WebTransport server certificate hashes do not
provide mutual client-certificate authentication, and TLS to a relay does
not prove end-to-end cryptographic identity of another peer
([W3C WebTransport](https://www.w3.org/TR/webtransport/)).
Browser PQ primitives alone do not provide the required transport
([W3C PQ transition](https://www.w3.org/news/2026/what-w3c-is-doing-on-cryptographic-agility-and-pqc-transition/)).

A concrete standard-based investigation is to port an independently
reviewed upstream TLS 1.3 implementation (e.g. OpenSSL 3.5+ with memory
BIOs and SSL_do_handshake) to browser WASM, carrying its end-to-end TLS
records inside a bounded reliable opaque transport that an untrusted
relay never terminates. Use the same required algorithms, exact mTLS
pins and peer/chain ALPN; prove negotiation and interoperability with
the native endpoint, correct browser-entropy integration, side-channel
safety, bounded buffering/backpressure, downgrade/relay-substitution
rejection, revocation/session invalidation, reconnect and large-message
behavior. Native-source review is not sufficient for the WASM port.
This is an evaluation path, not implemented or approved for launch.
See OpenSSL [memory BIO](https://docs.openssl.org/3.5/man3/BIO_s_mem/),
[handshake](https://docs.openssl.org/3.5/man3/SSL_do_handshake/) and
[configuration](https://docs.openssl.org/3.5/man3/SSL_CONF_cmd/).
No bespoke cryptographic handshake or classical fallback is proposed.

## Reproducible tests

Build with a Node runtime supporting ML-DSA-87 JWK import/export and the
native PQ TLS profile, plus OpenSSL CLI supporting ML-DSA-87 certificate
generation. Run `npm run build` then
`node --test test/pq-discovery.test.js test/pq-tls.test.js`.
All identities, certificates and directory files are synthetic temporary
fixtures. Tests cover cryptographic binding, strict parsing, policy,
expiry/replay/rotation/revocation, durable cross-process CAS and a private
loopback TLS exchange.

### Prelaunch public resolved-address guard (not a public dialer)

The Node-only `@netpeer/swarm/pq-public-endpoint` candidate exports
`PublicPqEndpointGuard`. It performs **no DNS queries or socket operations on
its own** and does not change the fixed-loopback PQ TLS transport. A candidate
future caller must provide a trusted, cancel-aware resolver, a current
`PqDiscoveryDirectory` and an explicit operator endpoint/IP/port egress
policy. The directory's signed lease is required before resolution; all
answers (up to 32) must independently pass the address and operator policy.
Mixed allowed/forbidden answers are rejected as a whole. A public-looking IP
is not necessarily globally routed or safe to reach from a particular host.

The conservative IP policy uses Node's IP parser and subnet library and
rejects all special-purpose blocks listed in the [IANA IPv4 registry](https://www.iana.org/assignments/iana-ipv4-special-registry)
and [IANA IPv6 registry](https://www.iana.org/assignments/iana-ipv6-special-registry)
as reviewed on 2026-12-27, including globally reachable exceptions, plus
multicast/reserved IPv4 and all IPv6 outside ordinary 2000::/3 unicast.
Mapped/translated IPv6, scopes, ambiguous numeric aliases and internal or
special-use DNS names cannot become dial targets. Restrictive false negatives
are intentional; keep the registry policy current before release. Local
routing, VPN/NAT/proxies and future allocations still need external egress
controls and explicit per-destination operator authorization.

The guard snapshots a canonical verified lease, rechecks it and operator
policy after asynchronous resolution, returns only a frozen single-use
literal host, IP family and port plus the original signed TLS SNI and
certificate pin, disables alternate-family selection and supplies a rejecting
secondary lookup function. The caller must pass these exact literal options
to a reviewed TLS dialer, never the advertised DNS hostname as the socket
host; it must verify the PQ TLS profile, mutual authentication, and SAN,
then call `assertConnectedTarget` on actual remote address, port and
presented DER before admitting frames. `assertBeforeConnect` is required
immediately before initiating that one dial. The lease, pin, egress policy,
literal connected destination and bounded attempt lifetime are checked again.
One-shot grants cannot be reused or transferred to another guard. Pending
resolver/store work is bounded (16 slots, 2-second caller deadline; a
non-cooperating resolver retains its slot until settled). Re-prepare on a
new attempt; never silently select a secondary address, DNS lookup, or
classical connection.

Run `npm run test:pq-public-endpoint` for signed synthetic lease tests with
mock DNS answers and mock connected-socket metadata only. The guard is a
building block, **not an integrated public transport or proof of public
reachability**. Production still requires reviewed canonical admission and
automatic policy refresh, a reviewed actual dialer that enforces the literal
connect and no proxies/redirects, per-frame and idle policy invalidation,
resolver cancellation and global/per-peer limits, current special-use
registries, firewall/egress policy, end-to-end TLS interoperability and
independent security review. Do not enable public listeners or dialing with
this candidate alone.
