# Register Canary Homes with a second Convex deployment

Status: accepted.

The Canary dashboard (`canary.nemu.sh`) runs Canary Convex functions, so it needs its own long-lived Convex deployment, the Canary Convex. A Canary function change must never break the Stable dashboard or mobile. A Home on the Canary Release channel registers with **both** production Convex and the Canary Convex. It publishes its Membership routing projections and Invitations to both, and reads Relay mail and Local link setup offers from both. Production Convex stays the Home's main registration, so the mobile app, which talks only to production Convex, keeps reaching Canary Homes. Moving data between deployments is never needed: the Controller is authoritative and re-projects everything it publishes.

The Canary Convex site URL is carried in the signed Canary Release manifest as the stack file `channel/canary-convex-site-url`, not as a new top-level field and not in the Controller build. Today's Updaters reject unknown manifest fields, so a field would stop every Canary Home updating; they skip unknown stack files, and no Updater writes this one to disk. Promotion publishes a Release candidate's unchanged build as Stable (ADR-0035), so a URL compiled into the build would follow it to Stable Homes. The channel decides whether a Home registers with the Canary Convex; the build does not.

## Lifecycle

- **Switch to Canary.** Core registers with the Canary Convex and publishes its projections, then asks the Updater to switch. If registration fails, the switch is refused and the Home stays on Stable. If the Updater refuses, Core deregisters.
- **Switch to Stable.** Core deregisters and deletes its rows from the Canary Convex. The Canary Convex holds nothing about Stable Homes except their Trial records (see Trials).
- **Startup.** Core registers with the Canary Convex the Updater reports, and deregisters when it reports none but the Home still remembers a Canary registration. Core remembers the Canary Convex site URL in Home data before it first contacts it and forgets it only after deregistering, so a failed deregister retries in the background and again after a restart.
- **Fresh Canary install.** The Home registers with both on first start, taking the URL from the Canary manifest it fetches during bootstrap.

Both deployments trust the production Clerk instance, so an Account is the same person on both dashboards.

## Trials

Amended by ADR-0055 (NEM-609): a Home gets one Trial, whichever channel it is on, so the two deployments share Trial records. Production Convex is the authority. To start a Trial on Canary, the Canary Convex asks production, which answers with the Home's existing Trial or records a new one, and the Canary Convex stores that answer. If production can't be reached, no Trial starts. Production also pushes each new Trial to the Canary Convex. So the Canary Convex does hold one fact about Stable Homes, the Trial record, and it keeps that record when a Home switches back to Stable. The two authenticate with a shared secret.

## Considered options

- **Both dashboards share production Convex.** Rejected: every Convex function and schema change would have to work with both dashboards at once, so a Canary change could break Stable.
- **Keep the Convex preview deployment.** Rejected: preview deployments expire after 5 to 14 days, taking Canary Homes' registrations with them.
- **Canary Homes register only with the Canary Convex.** Rejected: mobile could no longer find, relay to or pair with them.
- **A Canary mobile build pointed at the Canary Convex.** Rejected: mobile releases go through app review and stay on Stable.
- **Store the Release channel in Convex so dashboards can route before connecting.** Rejected by the privacy rules. Dashboards read the channel from the Controller's System status (local, with no manifest download) after connecting, then redirect.

## Consequences

- The Canary dashboard must manage a Home still running the previous Stable Release, because the switch can finish before a Canary Release installs.
- The Canary dashboard lists only Canary Homes, with a link to `app.nemu.sh` for the rest. The Stable dashboard lists every Home.
- A dashboard redirects only on a channel the Controller reported. A Canary dashboard that can't find a Home shows a message and a link instead of redirecting, so the two never loop.
- `canary.nemu.sh` must be in the production Clerk instance's allowed origins.
