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

A Home may keep Cloud backups while it is a Covered Home: Convex keeps the
newest 7 on the Cloud Plan or during a Trial, and 30 on the Cloud+ Plan
(`backupsPerHome`). A smaller Plan deletes the extra ones only when the next
backup is recorded. Newest and oldest, here and under Storage caps, mean the
order in which Convex recorded the backups, because a Controller's clock can be
wrong. Lists show and sort by the Controller's own date (`createdAt`).
A Home that stops being covered stops
uploading at once and keeps its backups restorable for 30 days; the hourly
`sweep Cloud backups` cron deletes them after that. Opting out or
deregistering deletes them at once.

The Controller uploads the sealed archive straight to a Convex upload URL
(`/backups/upload-url`), then records it (`/backups/record`). Owners list
backups and get one-time, 10-minute download grants over the websocket
(`cloudBackups:*`); `/backups/download?grant=` redirects to the stored file,
so no archive streams through an HTTP action. Convex stores only a
SHA-256 of a grant's token.

### Storage caps

While `PLANS_ENFORCE_STORAGE` is on, `cloudBackups:record` keeps each Home
within `homeBytes` and each paying Account within `accountBytes`. A Trial has
no payer, so only `homeBytes` applies. One transaction reads the usage and
records the backup, so two Homes uploading at once can't pass the cap
together. Sizes come from Convex storage metadata.

1. Retention picks the backups past the count.
2. If the new backup still doesn't fit, the same Home's oldest backups are
   picked too. Its 2 latest stay (`MIN_BACKUPS_KEPT`), and the new one counts
   as one of them. Another Home's backups are never touched.
3. If it fits now, it is recorded and the picked backups are deleted.
   Otherwise the answer is 413 `storage_limit`, the upload is deleted and
   every recorded backup stays.

Backups under an older Backup key than the new one have no such protection,
because the rotation deletes them anyway (ADR-0050). So a rotation completes
at the cap. It is refused only if the new backup doesn't fit without them.

Nothing else deletes for space: a Home over its cap when the switch goes on
keeps everything until its next backup.

A Controller that sends `keyGeneration` to `/backups/upload-url` gets
`remainingBytes` back, the largest archive that would fit. Its Archiver stops
the upload past that size. `/backups/status`, `cloudBackups:listForHome` and
`plans:home` report `usedBytes` and `allowedBytes`. `allowedBytes` is the
Home's cap, or what the Account's other Homes leave if that is less. They
report it with the switch off too, so Owners are warned before it goes on.

`convex-test` runs one mutation at a time. To check simultaneous uploads, run
this against the local backend below:

```bash
node packages/cloud/scripts/check-storage-cap.mjs
```

It replaces the rows of five tables there.

Names, prices and limits are in `PLAN_CATALOG`, in `@nemu/protocol/plans`.
Cloud is stored as `supporter` and Cloud+ as `whale`, because released
Controllers read those values.

### Covered Homes

`homeEntitlement` (`src/lib/plans.ts`) is the one check for whether a Home is
covered, by which Plan and who pays. It works the answer out on every read and
stores nothing.

- A Plan covers Homes its Account owns: an active `owner` route at the Home's
  current identity epoch. Cloud covers 1 and Cloud+ covers 3.
  Members' Plans never count.
- An Owner chooses Homes with `plans:chooseHomes`, kept in `hostedHomes`. The
  Homes they chose are covered first, in that order. Any slots left go to their
  other Homes, the one registered first before the rest, then by Controller ID.
  So with nothing chosen, the Homes registered first are covered.
- A downgrade keeps the Homes at the front of that order, and an upgrade covers
  the next ones at once.
- A Home the Account no longer owns, or that is deleted, frees its slot for the
  next one. A restore keeps the Controller ID, so it keeps the choice.
- When several Owners cover a Home, the best Plan counts, then the lowest
  Account ID. The Home uses a slot of each of them, and its storage counts only
  towards the one that pays.
- A running Trial counts as the Cloud Plan when no paid Plan covers the Home. It
  has no payer and uses nobody's slot or storage.

The apps read `plans:overview` (the Account) and `plans:home` (one Home).

### Remote access through the Relay

With `PLANS_ENFORCE_RELAY` on, `relay:send` refuses a request for a Home that
isn't covered with the code `relay_plan_required`. It checks the Membership
first, so nobody outside the Home learns about its Plan. The Relay never looks
inside an envelope, and encryption is the same on every Plan.

- A request the Relay accepted before is still delivered, answered, read and
  acknowledged.
- A push to a Home that isn't covered is dropped and answered with success, so
  released Controllers don't try again.
- Registration, claiming, Memberships, Invitations, Local link setup and
  listing, downloading and restoring Cloud backups never check a Plan. Neither
  does a Channel handoff over a Local link. Over the Relay, a handoff is a
  request like any other.

`homeEntitlement` runs on each request and push, so keep what it reads rarely
written: a write to any of it makes a request running at the same time start
over. That is why registering a Controller again under the same name writes
nothing, and why `coveredHomes` reads `controllers` only when an Account owns
more Homes than its Plan covers. Measured on a local backend on 2027-01-01, a
send reads 14 documents (4.3 KB) instead of 8 (2.2 KB) for one Owner with one
Home, and 51 (18.6 KB) for three Owners with ten Homes each. The median time
was 63 ms and 69 ms, against 64 ms and 61 ms with the rule off.

### Plans from Polar

Polar takes the payments and holds each subscription. The Plan page buys,
changes, cancels and keeps a Plan through `billing:*`.

A webhook at `/polar/webhook` only says that something changed. `syncAccount`
(`src/lib/billing.ts`) then reads the customer's subscriptions from Polar and
stores the result in `accountPlans`. Buying, refreshing and the daily
`reconcile Plans with Polar` cron use it too. Changing, canceling and keeping
store what Polar answered to the change (`changeSubscriptions`), so a change that
worked is never reported as failed. `eventAt` is the time just before
the read, and a read older than the stored one is ignored, so the order in which
webhooks arrive doesn't matter.

| Subscription status | What it gives |
| --- | --- |
| `active`, `trialing` | The Plan, also while it is set to cancel, until the period ends |
| `past_due` | Nothing. The Home's 30-day grace starts at once, and ends if the payment succeeds |
| Anything else | Nothing |

`accountPlans.endsAt` is when a canceled Plan ends or a scheduled change starts,
and `next` is what follows; without it that is Community. Once `endsAt` passes,
the Account reads as the new Plan even if Polar says nothing, so there is no gap
in coverage. `plans:expireAccountPlan`, scheduled for that moment, rewrites the
row, which starts the grace and updates open apps: Convex reruns a live query
only when a row it read is written, not when time passes. `trials:expire` does
the same for a Trial, and the hourly sweep starts any grace they missed.

**Products.** A Polar product says which Plan it sells in its metadata,
`nemu_plan` = `supporter` or `whale`, and its billing cycle gives the interval.
No product ID is configured. A product without that key belongs to another app
and is ignored. A product with the key but another value or billing cycle, two
products for the same Plan and interval, or a price that isn't the one in
`PLAN_CATALOG` is a mistake in Polar. It is logged as `Billing problem`, nothing
is sold with it, and nobody loses a Plan because of it. Canceling still works. Never remove the key from
a product that people subscribe to: it would look like another app's, and they
would lose their Plan.

**Customers.** The checkout needs a Polar customer with the Clerk user ID as its
external ID and the Account's verified primary email from Clerk. Polar then locks
the email, so nobody can buy onto someone else's customer and open its portal. A
customer with that email and no external ID becomes this Account's. One that
belongs to another Account is refused.

**Changes.** A higher Plan, or the same Plan by the year, starts and is charged
now. Anything else starts when the paid period ends (`changesNow` in
`@nemu/protocol/plans`). `billing:changePlan` takes whether the dialog said the
change starts now, and refuses if that is no longer true. Canceling an unpaid Plan
ends it at once, so Polar stops trying the card. Each Account can make 20 billing
calls a minute, because Polar limits the whole organization.

**Deleted Accounts.** Clerk's webhook at `/clerk/webhook` only handles
`user.deleted`. It forgets the Plan, then deletes the Polar customer and its
personal data, which ends the subscription and any open checkout. Only a customer
that Nemu created (`nemu_created` in its metadata) and that pays for nothing else
is deleted. Otherwise only the Nemu subscription ends, and the log names the
customer that was kept. `deletedAccounts` keeps the Account's ID for three days, so
a late read can't bring the Plan back. While Polar hasn't confirmed, the row stays
(`polarPending`) and the daily cron tries again.

### Trials

`plans:startTrial` gives a Home its one 30-day Trial of the Cloud Plan. Any Owner
can start it, without a card. The `trials` row holds the Controller ID, the
start and the end. Deregistering doesn't delete it, so a restored or
re-registered Home can't start a second one. Starting a Trial that is already
running returns its end date and changes nothing.

A Canary Home is registered with two deployments (ADR-0045), so production
decides. Canary posts to production's `/trials/claim` and stores the Trial it
gets back, which may be one the Home already had. If production can't be
reached, the Trial doesn't start (`trial_unavailable`). Production pushes each
new Trial to Canary's `/trials/record` and retries for about 15 hours. A push
that never lands does no harm, because Canary asks production before it starts
one. Both endpoints answer 503 until `TRIAL_SYNC_SECRET` is set and 401 to a
wrong secret. A failed sync logs `Trial sync failed` with the reason.

### Switches and variables

All of these are Convex environment variables. A switch is on only when its
value is exactly `true`.

| Variable | When on |
| --- | --- |
| `PLANS_BILLING` | People can buy or change a Plan. Off, they can still cancel, keep and pay for the one they have |
| `PLANS_TRIALS` | Owners can start Trials from this deployment. Turning it off doesn't end a running Trial |
| `PLANS_ENFORCE_HOMES` | A Plan covers only as many Homes as it allows. Off, it covers every Home its Account owns |
| `PLANS_ENFORCE_STORAGE` | A Cloud backup that doesn't fit the storage caps is refused. Off, only the number kept is limited |
| `PLANS_ENFORCE_RELAY` | The Relay takes new requests only for a Covered Home |

| Variable | Development | Canary | Production |
| --- | --- | --- | --- |
| `CLERK_WEBHOOK_SECRET` | Development endpoint's | Canary endpoint's | Production endpoint's |
| `TRIAL_AUTHORITY_URL` | Unset | Production's `https://….convex.site` | **Unset** |
| `TRIAL_MIRROR_URL` | Unset | Unset | Canary's `https://….convex.site` |
| `TRIAL_SYNC_SECRET` | Unset | The same random value | The same random value |
| `CLERK_SECRET_KEY` | Development instance's | Production instance's | Production instance's |
| `POLAR_SERVER` | `sandbox` | `production` | `production` |
| `POLAR_ACCESS_TOKEN` | Sandbox token | Production token | Production token |
| `POLAR_WEBHOOK_SECRET` | Sandbox endpoint's | Canary endpoint's | Production endpoint's |

`CLERK_SECRET_KEY` is always needed: a checkout looks up the Account's email with
it. With any other `POLAR_SERVER`, or without the token, every purchase is refused
with `billing_unavailable`.

Production starts Trials without a mirror. Canary without
`TRIAL_AUTHORITY_URL` would hand out Trials of its own, so set that before
`PLANS_TRIALS`.

### Runbook: launch the Plans

Do development first, then Canary, then production. In the commands, `$TARGET`
is `dev`, the Canary deployment's name, or `prod`; run them in
`packages/cloud`. Development uses Polar's [sandbox](https://sandbox.polar.sh),
which takes Stripe's test cards. Canary and production share one Polar
organization and the production Clerk instance, so steps 1.1 and 1.2 are done
once for both. Changing anything in production needs Kevin's approval.

**1. Polar.** An organization only for Nemu is best:

- The checkout, emails and card statements show the organization's name. Its own
  would show Nemu.
- One subscription per customer counts every product in the organization, so
  someone who subscribes to another app in it can't buy a Plan.
- Deleting a Nemu Account deletes the Polar customer Nemu created for it, with any
  one-time purchases from the other app. A customer that is kept stays tied to the
  deleted Account, because Polar can't change an external ID, so the same email
  can't buy a Plan from a new Account.

1. In **Settings**, set:

   | Setting | Value | Why |
   | --- | --- | --- |
   | Payments, Default payment currency | USD | `PLAN_CATALOG` is in USD |
   | Payments, Default tax behavior | Exclusive | Prices are before tax |
   | Subscriptions, Allow multiple subscriptions | Off | Polar refuses a second payment |
   | Subscriptions, Grace period for benefit revocation | Immediately | The same rule as `past_due` above |
   | Customer Portal, Allow plan changes and Allow pausing | Off | Plans change only on the Plan page |
   | Customer Portal, Allow email address changes | Off | The email is the Clerk Account's |
   | Customer Notifications | On | Receipts, renewals, failed payments and cancellations |

2. Create four products in the **Catalog**, each with one fixed price, no trial,
   and **Visibility** Private. A private product is sold only by our checkout.

   | Name | Metadata `nemu_plan` | Billing cycle | Price |
   | --- | --- | --- | --- |
   | Cloud | `supporter` | Every month | $6.50 |
   | Cloud | `supporter` | Every year | $66.00 |
   | Cloud+ | `whale` | Every month | $12.00 |
   | Cloud+ | `whale` | Every year | $120.00 |

   To change a price, change it here and in `PLAN_CATALOG` together. Purchases are
   refused while they differ. People who already subscribe keep their price.
3. In **Settings, Access Tokens**, create a token for this deployment with the
   scopes `products:read`, `subscriptions:write`, `customers:write`,
   `checkouts:write` and `customer_sessions:write`. Each write scope also reads.
4. In **Settings, Webhooks**, add `https://<deployment>.convex.site/polar/webhook`
   with the format **Raw**, the API version **2026-10** and the events
   `subscription.created` and `subscription.updated`. Polar sends `updated` with
   every later change. Canary and production each need their own endpoint.
5. Set the variables. Each command without a value asks for it:

   ```bash
   npx convex env set POLAR_SERVER sandbox --deployment $TARGET   # or production
   npx convex env set POLAR_ACCESS_TOKEN --deployment $TARGET
   npx convex env set POLAR_WEBHOOK_SECRET --deployment $TARGET
   npx convex env set CLERK_SECRET_KEY --deployment $TARGET
   ```

Polar removes an API version about six months after it becomes the current one.
Before `2026-10` goes in April 2027, change `API_VERSION` in `src/lib/polar.ts` and
the version of each endpoint.

**2. Clerk webhook.** In the Clerk dashboard, under Webhooks:

1. Add an endpoint `https://<deployment>.convex.site/clerk/webhook` with the event
   `user.deleted`. The production instance needs two: one for Canary, one for
   production. Remove `subscription.*` from an older endpoint; those events are
   answered with 200 and ignored.
2. Run `npx convex env set CLERK_WEBHOOK_SECRET --deployment $TARGET` and paste
   the endpoint's signing secret. Until it is set the endpoint answers 503, so
   Svix retries.
3. Send a test event from the endpoint's page and expect a 200. A 401 means the
   wrong secret.

**3. Trial sync** (Canary and production only). Both must already run a build
with `/trials/claim`.

```bash
secret="$(openssl rand -base64 32)"
printf %s "$secret" | npx convex env set TRIAL_SYNC_SECRET --deployment prod
printf %s "$secret" | npx convex env set TRIAL_SYNC_SECRET --deployment "$CANARY"
unset secret
npx convex env set TRIAL_AUTHORITY_URL https://<production>.convex.site --deployment "$CANARY"
npx convex env set TRIAL_MIRROR_URL https://<canary>.convex.site --deployment prod
```

**4. Turn it on**, one step at a time:

1. **Clients.** Release the apps that read `plans:overview` and `plans:home`, then
   `npx convex env set PLANS_BILLING true --deployment $TARGET`. Buy a Plan, change
   it, cancel it and keep it, and look at the row after each step with
   `npx convex data accountPlans --deployment $TARGET`. In Clerk, hide every Plan
   under Billing, so its Billing tab at `/account/billing` sells nothing. With the
   switch off, people can still cancel, keep, and open Polar's portal.
2. **Trials.** `npx convex env set PLANS_TRIALS true --deployment $TARGET`.
   Start one on a test Home. On Canary, check that `npx convex data trials`
   shows the same dates on both deployments.
3. **Home limit**, once Owners have had time to choose their Homes:
   `npx convex env set PLANS_ENFORCE_HOMES true --deployment $TARGET`. Homes
   over the limit start their 30-day grace at the next hourly sweep.
4. **Storage caps.** `npx convex env set PLANS_ENFORCE_STORAGE true --deployment $TARGET`.
   Nothing is deleted until a Home's next backup.
5. **Relay.** Keep this order on Canary and again on production:
   1. Release the dashboard and the mobile app that know
      `relay_plan_required`, and give people time to update. Older ones don't
      back off. Measured, they sent 3 to 67 refused requests a minute, against
      1 for the new ones. The mobile app talks only to production, so Canary
      needs only the dashboard.
   2. Check that `PLANS_TRIALS` is on, so that every new Home can still try
      the Relay.
   3. `npx convex env set PLANS_ENFORCE_RELAY true --deployment $TARGET`.
   4. Open a Home without a Plan or a Trial away from its home network. It
      should say that remote access needs a Plan, and still work on the home
      network. Then open a Covered Home away from home.

To undo a step, set its switch to `false`. Homes covered again leave the grace
at the next sweep, with their Cloud backups, if it is within the 30 days.

**5. Kevin's old subscription.** Clerk still charges for it, and nothing here reads
it any more. Its row in `accountPlans` has a Plan but no `subscription`, so the
Plan page shows the Plan and sells nothing, and neither the cron nor a refresh
changes it. On production:

1. Cancel the old subscription in Clerk, under Billing, Subscriptions.
2. End the old Plan, on Canary too if it has the row. The Homes keep their Cloud
   backups for 30 days.

   ```bash
   npx convex run plans:setAccountPlan "{\"accountId\":\"user_…\",\"plan\":\"community\",\"eventAt\":$(date +%s)000}" --deployment $TARGET
   ```

3. Buy a Plan on the Plan page, and check that the row now has a `subscription`.
4. Turn off Billing for users in Clerk. Until then its tab still opens at
   `/account/billing`.

### Reconcile with Polar after missed webhooks

Polar turns an endpoint off after 10 events in a row that failed all their
retries, and emails the organization. Fix the cause and turn it on again in
**Settings, Webhooks**. The daily cron repairs what was missed, or repair it now:

```bash
npx convex run polar:reconcile '{}' --deployment $TARGET
```

It reads every Account that subscribes to a Nemu product or has a stored
`subscription`, one at a time, and waits when Polar says it goes too fast. It is
safe to run again. Canary and production each keep their own `accountPlans`, so
run it on both. It prints:

- `changed`: the Accounts it corrected, with the Plan before and after.
- `failed`: Accounts it left alone, and why.
- `unknownToPolar`: Accounts with a paid Plan that Polar has no subscription for.
  It leaves them alone.

## Controller health alerts (ADR-0029, NEM-233)

An Owner opts one phone in to health alerts for one Home. The opt-in is a
row in `healthPushTokens`, which holds the Account, the Controller, the
Access Client and the phone's Expo push token. Without a row, nothing is
sent.

The Controller reports `{ "alertType": … }` at `/controllers/health-alert`
with its Controller session. The type is `health_warning`,
`health_critical`, `restarter_exhausted` or `health_recovered`, and a body
with anything else in it is refused. Each Controller may send 6 alerts at
once and 12 an hour. Convex then sends one of two fixed texts through the
Expo Push Service, so a notification never says which Home, service or
metric it is about. Its only data is the ID of the row it was sent for.

`healthAlertRecipients` in `src/lib/healthPush.ts` is the one place that
picks who gets an alert. A rule about who may have them belongs there.

Alerts go out only while the Home is a Covered Home. No switch turns that
off. A Controller that reports an alert for any other Home still gets a 200,
so it doesn't try again. The opt-ins stay, so alerts start again on the same
phones once the Home is covered. Anyone can opt in or out at any time.

This rule is for health alerts only. An alert about an Account's security, or
a future safety alert such as a leak or smoke, must stay free, so give it its
own recipients function and rate limit instead of adding a type here.

A row is deleted when its Owner opts out, loses the Access Client, the
Owner role or the Membership, when the Home deregisters, when Clerk deletes
the Account, and when Expo reports `DeviceNotRegistered`. Convex checks
Expo's receipts for that 15 minutes after each send.

If enhanced push security is on in the Expo project, run
`npx convex env set EXPO_ACCESS_TOKEN …`. Without it, sends carry no
access token.

## Usage and what each Home costs

`homeUsage` has one row per Home, month and coverage (`free`, `trial` or
`paid`), kept for 13 months or until the Home is deleted. `usage:report`
prices them. It is an internal function, so only someone with access to the
deployment can run it:

```bash
npx convex run usage:report '{"month":"2027-01"}' --deployment $TARGET
npx convex run usage:report '{"month":"2027-01","payments":{"count":12,"grossUsd":84.5}}' --deployment $TARGET
```

Take `payments`, the number of payments in the month and their total before
fees and with tax, from Polar. The report gives the average, median and 90th percentile
cost per Home for each coverage, each Home's own cost, and the cost per paying
Home with fixed costs and payment fees. A Home that changed coverage during
the month counts once in each.

### How it is counted

| What | How |
| --- | --- |
| Requests, responses, pushes and acknowledgements | 1 in 20 is sampled, and adds 20 |
| Response reads | The app adds how often it has read to its next acknowledgement, which is sampled with it |
| Backup uploads, offered downloads and downloads | Each one |
| Stored backup bytes and days | Once a day, at 00:10 UTC |

A Relay poll is a query, which can't write, so it never causes a write. A
sampled step reads the Home's coverage and writes one row: about 3.6 KB of
database I/O on a local backend, or about 180 bytes for each Relay message on
average. The 1 in 20 also keeps messages that arrive together from waiting on
the same row. A Home with few messages is
therefore only roughly right: with 1,000 requests, expect to be within about
14% two times out of three. Totals over many Homes are much closer. Set the
rate with `RELAY_SAMPLE_ONE_IN` (`src/lib/usage.ts`).

Deploy Convex before an app that reports its reads. An older deployment
refuses the `reads` argument, and with it the acknowledgement.

Convex's own numbers can't replace this. Its log streams and usage page report
calls and bytes for each function or day, but not for each Home. Use them to
check the totals.

### What the report doesn't know

It never fills in a missing number. `gaps` lists:

- `unfinished_month`: the month isn't over.
- `days_not_measured`: days on which the daily measurement didn't run, such as
  those before this was deployed. Nothing is scaled up to cover them.
- `reads_not_reported`: an app too old to report its reads acknowledged
  messages. Its Homes cost more than shown, and have `readsNotReported`.
- `payments_not_given`: no `payments`, so there is no total per paying Home.

It also leaves out:

- refused requests, because a refusal undoes everything the function wrote
- reads since an app's last acknowledgement, if it closes before the next
- Homes deleted since, because their rows are deleted with them
- everything else Convex runs, such as registration, Local link setup, the
  Plan pages, scheduled jobs, database storage and the compute of HTTP actions
- what Convex includes for free each month, so a small deployment pays less

### Rates

`RATE_TABLES` (`src/lib/usageRates.ts`) holds the prices, newest first, each
named after the day they were read. To change a price, add a table in front
and keep the old ones: `{"month":"…","rates":"2027-01-01"}` prices a month
with an older one. `monthlyFixed` is the place for base fees, and `payment`
for payment fees.

The prices in `2027-01-01` are Convex Professional's beyond what it includes
($2 per million function calls, $0.20 per GB of database I/O, $0.12 per GB of
egress, $0.03 per GB of stored files a month), $25 for one Convex developer,
$20 for Vercel Pro, and Polar's 5% + $0.50 for each payment, tax included. Polar
also takes 1.5% for cards from outside the US and passes on Stripe's payout fees.
The report leaves both out. Convex
doesn't say whether its GB is decimal, so it is taken as decimal. It also
doesn't say whether cached queries count as calls. They are counted here.

`perOperation` and `databaseIoPerRelayByte` were measured on a local backend
on 2027-01-01, for a Home with one Owner. A request and its response each
count as two calls, because the Controller's subscription runs again for both.
Against Convex's own log of a local run, the modeled database I/O was 17% too
high. About half of that is reads that Convex answered from its cache.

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
