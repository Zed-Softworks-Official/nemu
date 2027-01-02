# Offer Nemu Cloud plans for hosted services

Status: accepted. Amends ADR-0050. The Plan names, prices and Clerk slugs ship first (NEM-608). The other rules ship in later tickets of NEM-607.

Everything that runs on the Controller is free and stays free: Devices, Automations, History, Local backups, Updates, household sharing and every Local link. No local code checks a Plan. A Plan pays only for services that cost us money to host: remote access through the encrypted Relay, Cloud backups, and push notifications away from home once they exist.

There are three Plans, in USD before tax:

| | Community | Nemu Cloud | Nemu Cloud Plus |
| --- | --- | --- | --- |
| Price | Free | $6.50 a month or $65 a year | $12 a month or $120 a year |
| Covered Homes | 0 | 1 | 3 |
| Cloud backups kept per Home | 0 | 7 | 30 |
| Cloud backup storage | None | 1 GB per Account | 9 GB per Account, 3 GB per Home |

Nemu Cloud was the Supporter Plan and Nemu Cloud Plus was the Whale Plan. Older ADRs use those names. The stored values `community`, `supporter` and `whale` don't change, because released Controllers read only those. Names, prices and limits live in one catalog, `packages/protocol/src/plans.ts`, which the cloud and the apps both read.

**Covered Homes.** A Plan belongs to an Account and covers Homes that Account owns, up to the Plan's limit. The Owner chooses which are covered first, and their Homes registered first fill the slots that are left. Everyone in a Covered Home gets its hosted services. Members don't pay, and their own Plans don't count. When the Plans of two Owners cover the same Home, the better one counts, then the lowest Account ID. The Home uses a slot of each, and its Cloud backup storage counts only towards the Account whose Plan counts.

**Trial.** Each Home gets one 30-day Trial of Nemu Cloud, with no card. Convex remembers the Trial by Controller ID and keeps that record after the Home is deleted, so a Home can't start a second one.

**Enforcement.** Convex enforces every paid rule, because a check in an app or on a Controller can be skipped. Buying a Plan, starting a Trial, the Home limit, the storage caps and the Relay rule each have a server-side switch that starts off, so each can be turned on, or off again, without a Release.

**Losing coverage.** When a Home stops being covered, new Cloud backups stop at once. Existing ones stay listed and can be downloaded for 30 days before Convex deletes them. Setting up a Home, Memberships, Invitations and security alerts about an Account never need a Plan.

**Clerk.** Clerk Billing holds the subscription, and its webhook sets the Account's Plan. Both the old slugs and the new ones, `nemu-cloud` and `nemu-cloud-plus`, are accepted. An active subscription with a slug we don't know is refused, so the event is retried and the Account keeps the Plan it had. Treating it as Community would take away something a person paid for because of a mistake in our configuration.

## Considered options

- **Charge for local features.** Rejected. A Home has to keep working without us.
- **Check the Plan in the apps or on the Controller.** Rejected. Anyone can change those, and a Home that is offline couldn't refresh the answer.
- **Attach the Plan to a Home.** Rejected. Clerk bills an Account, and an Owner with several Homes would need a subscription for each.
- **Ask for a card to start the Trial.** Rejected. Trying the service shouldn't risk a charge nobody meant to make.
- **Rename the stored values with the Plans.** Rejected. Released Controllers would stop reading the Plan status.

## Consequences

- Convex stores which Homes each Account chose to cover, and one Trial record per Controller ID that outlives the Home (amends ADR-0011).
- The catalog lists the approved backup counts before they are enforced. Until NEM-611, Convex still keeps 2 and 7.
- A new slug in Clerk has to be added to the code before anyone can subscribe with it. Until then its webhook events fail and retry.
