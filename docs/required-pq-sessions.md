# Required session boundary (experimental, incomplete)

The session boundary is transport plumbing, not a cryptographic audit. The
optional [SPQ/1 provider](spq-handshake.md) implements an experimental handshake
behind explicit opt-in. Do not enable a public PQ network on that basis alone.
The suite name is a provider contract, not evidence of reviewed security.

A trusted local `security: { mode: 'required-pq', provider }` config applies to
WebRTC, WebTransport and Star circuit fallback. Star never supplies providers,
private keys or trust policy. Public connection access and connect events are
gated on provider authentication. Unsupported providers, timeouts, wrong peer
or namespace bindings and unauthenticated application data fail closed.
Reconnections and transport replacements create fresh sessions. Legacy mode
is unchanged when no security option is supplied.

The provider must implement the exported `SessionProvider` interface. It must
authenticate its complete, versioned handshake transcript, routing identities,
network, protocol version, optional chain ID, roles and suite; enforce key
confirmation, replay/sequence protection, per-direction nonce uniqueness and
forward-secret key lifecycle; and authenticate message IDs as associated data.
`ready` must resolve only after these checks, not after socket connection.
Key ownership and authorization must come from an explicit application trust
policy, not unauthenticated Star advertisements or routing IDs.

No plaintext circuit handler/request is allowed in required mode. Internal
circuit hello and frame carriage remain untrusted transport metadata. Provider
frames pass through bounded, binary-only per-peer reassembly with strict CRC,
length/count, timeout and queue limits; compression is disabled in this mode.
These resource checks do not replace authenticated encryption.

Boundary tests use intentionally fake providers; separate SPQ tests exercise
real cryptography. Neither establishes independent interoperability. Before
activation, the provider needs protocol review, known-answer/interoperability tests,
tamper/replay/downgrade/fault tests and native/browser coverage over every
transport. Leofcoin's PQ network guard remains in place. Beacon and Chat/Spaces
are separate migrations.
