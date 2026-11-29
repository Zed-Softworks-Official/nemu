# `@nemu/cloud`

Convex deployment for Nemu: Controller registrations and their public keys,
the Controller's signed Membership routing and Invitation projections, and the
ephemeral Relay mailbox. Convex holds no Membership role and cannot make a
Membership or an Invitation; the Controller is the authority for both. Home
device data never lives here.

## Controller session (JWT)

A Controller proves who it is by signing a single-use nonce from
`/controllers/challenge` with its Ed25519 identity key, at
`/controllers/register` (which binds a new Controller ID to that key) and at
`/controllers/session`. Convex then gives it a Controller session: a
short-lived ES256 JWT (issuer `https://nemu.sh/controller`) that every other
Controller endpoint takes as a bearer token. Generate the signing keys once:

```bash
node scripts/generate-controller-jwt.mjs
# commit packages/cloud/src/lib/controller.jwks.json
# pipe the printed PEM into: npx convex env set CONTROLLER_JWT_PRIVATE_KEY
# then push Convex so auth.config picks up the JWKS
```

## LAN certificates (NEM-122)

The Controller makes its LAN TLS key and sends a CSR to
`/controllers/tls/csr`; Convex orders the certificate on DNS-01 and stores
only the chain. Deployments that ran a release from before NEM-122 still hold
keys Convex made. After deploying, run this once:

```bash
npx convex run controllers:retireLegacyTlsKeys
```

It deletes every such key and keeps each certificate until the Controller
reports it has installed one for its own key; Convex then revokes the old
certificate. `controllers.tlsKeyPem` leaves the schema once this has run in
every deployment.
