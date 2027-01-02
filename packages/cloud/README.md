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

## Cloud backups and Plans (ADR-0050, ADR-0055)

A Home may keep Cloud backups while one of its Owners (an active `owner`
route at the Home's current identity epoch) is on Nemu Cloud or Nemu
Cloud Plus: Convex keeps the newest 2 or 7 (`PLAN_RETENTION`, until NEM-611
raises them to 7 and 30). Members' Plans never count. A Home that loses its
entitlement stops uploading at once and keeps its backups restorable for 30
days; the hourly `sweep Cloud backups` cron deletes them after that. Opting
out or deregistering deletes them at once.

The Controller uploads the sealed archive straight to a Convex upload URL
(`/backups/upload-url`), then records it (`/backups/record`). Owners list
backups and get one-time, 10-minute download grants over the websocket
(`cloudBackups:*`); `/backups/download?grant=` redirects to the stored file,
so no archive streams through an HTTP action. Convex stores only a
SHA-256 of a grant's token.

Names, prices and limits are in `PLAN_CATALOG`, in `@nemu/protocol/plans`. Nemu
Cloud is stored as `supporter` and Nemu Cloud Plus as `whale`, because released
Controllers read those values.

Plans come from Clerk Billing webhooks at `/clerk/webhook`:

1. In the Clerk dashboard, add a webhook endpoint
   `https://<deployment>.convex.site/clerk/webhook` subscribed to
   `subscription.created`, `subscription.updated`, `subscription.active`,
   `subscription.pastDue` and `user.deleted`.
2. `npx convex env set CLERK_WEBHOOK_SECRET whsec_…` with its signing
   secret. Until it is set the endpoint answers 503, so Svix retries.
3. Check the plan slugs in `CLERK_PLAN_SLUGS` (`src/lib/plans.ts`) match
   the Clerk plans:

   | Clerk slug | Plan |
   | --- | --- |
   | `community`, `free_user` | Community |
   | `supporter`, `nemu-cloud` | Nemu Cloud |
   | `whale`, `nemu-cloud-plus` | Nemu Cloud Plus |

   An active subscription item with any other slug is refused with 503
   `unknown_plan`, so Svix retries it and the Account keeps its Plan. The log
   has the slug and the `svix-id`. Add a slug here before using it in Clerk.

Svix may deliver an event late, after a newer one, so a Plan event older
than the stored Plan is ignored. `user.deleted` forgets the Account's Plan
but keeps when Clerk deleted the Account (`deletedAccounts`, nothing else
about it), so a Plan event from before the deletion can't bring it back.

## A local Convex backend

`convex-test` runs the functions in Vitest. For checks that need a real
deployment, such as the claims of a Controller session JWT, start a
self-hosted backend in Docker (`convex dev --local` is deprecated, and
anonymous mode can't create a deployment with Convex CLI 1.51):

```bash
pnpm --filter @nemu/cloud backend:start   # start it if needed, push the functions
pnpm --filter @nemu/cloud backend:stop    # remove it and everything it stored
bash packages/cloud/scripts/local-backend.sh env
```

`start` can run again after a change to push it. The API listens on
`127.0.0.1:3210` and HTTP actions on `127.0.0.1:3211`
(`NEMU_CONVEX_LOCAL_PORT`, `NEMU_CONVEX_LOCAL_SITE_PORT`). `env` prints the
admin key and site URL, and the deployment's `CLERK_WEBHOOK_SECRET` for
signing test webhooks; source them to use `npx convex run`, `logs` or
`data`, but push only through the script. It pushes a copy of the
functions, kept under `~/.local/state/nemu/convex-local`
(`NEMU_CONVEX_LOCAL_DIR`), with a throwaway Controller JWT key pair in place
of the committed JWKS, so the backend accepts the sessions it issues.
`CLERK_JWT_ISSUER_DOMAIN` is a placeholder unless `NEMU_CLERK_JWT_ISSUER_DOMAIN`
names a Clerk instance. Core takes only an HTTPS site URL, so only Core's
loopback test links reach this one.

## Migrations

Deployments that ran an older release still hold data the current model
drops. After deploying, run each of these once; each works in batches and
reschedules itself until it is done:

```bash
npx convex run migrations:deleteRetiredTables
npx convex run migrations:clearLanTlsFields
```

- `deleteRetiredTables` deletes the rows left in the dropped `pairings`,
  `invites` and `acmeAccounts` tables.
- `clearLanTlsFields` clears every Controller's LAN address, LAN hostname,
  LAN certificate, CSR and legacy key (ADR-0044, NEM-338). These fields stay
  optional in the schema until it has run in every deployment; it returns 0
  when run again.

Controllers register with the version 2 format, which signs no LAN address.
Convex refuses version 1, so a Controller must be upgraded to register.
