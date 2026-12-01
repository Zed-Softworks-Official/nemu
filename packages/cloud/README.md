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

## Connection setup and the Claim window (ADR-0044)

A browser reaches its Controller over a Local link that it sets up through
a short-lived mailbox: `setup:postOffer` (an Account, rate-limited per
Account and per Controller), `setup:offersForMe` and
`setup:answerAsController` (the Controller), and `setup:answer` (only the
poster). Offers and answers are deleted two minutes after they are posted.

A Controller reports its Claim window at `/controllers/claim-window`. While
the window is open, Convex keeps the public network the request came from,
and `/controllers/on-your-network` (an Account bearer token) lists the
Controllers waiting to be claimed on the caller's network. Both are HTTP
routes because a websocket query carries no client address.

**Client address.** Convex does not hand an HTTP action the client address
directly. `lib/setup.ts` reads the right-most `X-Forwarded-For` entry, the
one Convex's edge appends, so a caller cannot choose it by sending its own
header. An IPv4 address must match exactly; IPv6 matches on the /64 prefix.
This header behaviour is not yet checked on a real deployment: confirm it on
Canary before the dashboard relies on the listing.

## LAN certificates (NEM-122)

The Controller makes its LAN TLS key and sends a CSR to
`/controllers/tls/csr`. Convex orders the certificate on DNS-01 and stores
only the chain. Once the Controller reports it has installed a certificate
for its own key, Convex revokes the old one whose key it made.

## Migrations after deploying the NEM-140 trust model

Deployments that ran a release from before NEM-122 and NEM-135 still hold
data the new model drops. After deploying, run each of these once; each
works in batches and reschedules itself until it is done:

```bash
npx convex run migrations:retireLegacyTlsKeys
npx convex run migrations:deleteRetiredTables
```

- `retireLegacyTlsKeys` deletes every LAN TLS key Convex made and keeps each
  certificate for revocation. `controllers.tlsKeyPem` leaves the schema once
  this has run in every deployment (NEM-148).
- `deleteRetiredTables` deletes the rows left in the dropped `pairings` and
  `invites` tables.
