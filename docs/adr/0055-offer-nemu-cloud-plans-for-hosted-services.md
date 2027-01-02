# Offer Cloud Plans for hosted services

Status: accepted. Amends ADR-0050. The Plan names and prices ship first (NEM-608). The other rules ship in later tickets of NEM-607.

Everything that runs on the Controller is free and stays free: Devices, Automations, History, Local backups, Updates, household sharing and every Local link. No local code checks a Plan. A Plan pays only for services that cost us money to host: remote access through the encrypted Relay, Cloud backups, and push notifications away from home once they exist.

There are three Plans, in USD before tax:

| | Community | Cloud | Cloud+ |
| --- | --- | --- | --- |
| Price | Free | $6.50 a month or $66 a year | $12 a month or $120 a year |
| Covered Homes | 0 | 1 | 3 |
| Cloud backups kept per Home | 0 | 7 | 30 |
| Cloud backup storage | None | 1 GB per Account | 9 GB per Account, 3 GB per Home |

Cloud was the Supporter Plan and Cloud+ was the Whale Plan. Older ADRs use those names. The stored values `community`, `supporter` and `whale` don't change, because released Controllers read only those. Names, prices and limits live in one catalog, `packages/protocol/src/plans.ts`, which the cloud and the apps both read.

**Covered Homes.** A Plan belongs to an Account and covers Homes that Account owns, up to the Plan's limit. The Owner chooses which are covered first, and their Homes registered first fill the slots that are left. Everyone in a Covered Home gets its hosted services. Members don't pay, and their own Plans don't count. When the Plans of two Owners cover the same Home, the better one counts, then the lowest Account ID. The Home uses a slot of each, and its Cloud backup storage counts only towards the Account whose Plan counts.

**Trial.** Each Home gets one 30-day Trial of the Cloud Plan, with no card. Convex remembers the Trial by Controller ID and keeps that record after the Home is deleted, so a Home can't start a second one.

**Enforcement.** Convex enforces every paid rule, because a check in an app or on a Controller can be skipped. Buying a Plan, starting a Trial, the Home limit, the storage caps and the Relay rule each have a server-side switch that starts off, so each can be turned on, or off again, without a Release.

**Losing coverage.** When a Home stops being covered, new Cloud backups stop at once. Existing ones stay listed and can be downloaded for 30 days before Convex deletes them. Setting up a Home, Memberships, Invitations and security alerts about an Account never need a Plan.

**Polar.** Polar sells the Plans as the merchant of record, so it also collects and pays sales tax. Clerk keeps sign-in only, and Clerk Billing is gone. Polar holds the subscription. A webhook only tells Convex to read that subscription again, so late, repeated or missed events can't leave a wrong Plan, and a daily check repairs what was missed. Each product names its Plan in its own metadata. A product that names a Plan we don't know is logged, and the Account keeps the Plan it had. Treating it as Community would take away something a person paid for because of a mistake in our configuration.

## Considered options

- **Charge for local features.** Rejected. A Home has to keep working without us.
- **Check the Plan in the apps or on the Controller.** Rejected. Anyone can change those, and a Home that is offline couldn't refresh the answer.
- **Attach the Plan to a Home.** Rejected. Polar allows a customer one subscription, and an Owner with several Homes would need one for each.
- **Stay on Clerk Billing.** Rejected. It is no merchant of record, so sales tax in every country would be ours to handle.
- **Ask for a card to start the Trial.** Rejected. Trying the service shouldn't risk a charge nobody meant to make.
- **Rename the stored values with the Plans.** Rejected. Released Controllers would stop reading the Plan status.

## Consequences

- Convex stores which Homes each Account chose to cover, and one Trial record per Controller ID that outlives the Home (amends ADR-0011).
- The backup counts apply at once. The storage caps wait for their switch (ADR-0050, NEM-611).
- Prices are in our catalog and in Polar. A Plan isn't sold while the two differ.
- Polar takes 5% + $0.50 of each payment, more than Clerk Billing with Stripe did.
- Deleting an Account also deletes its customer and personal data in Polar.
