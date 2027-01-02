# Limit cloud persistence to identity and routing

Convex may persist identity, Membership routing projections, Controller public identity, and invitations. It may later store an opaque encrypted Home backup after an Owner explicitly enables cloud backup, but Convex never receives the backup key and does not expose the archive as a Home model or History. Relay envelopes and their traffic metadata expire quickly. Cloud logs exclude envelope contents, Device identifiers, Commands, and Device state.

Amended by ADR-0044: Convex no longer keeps ACME records, because the Controller has no LAN certificate. It holds short-lived Local link setup offers, which are traffic metadata like Relay envelopes, and an unclaimed Controller's public network only while its Claim window is open.

Amended by ADR-0050: Convex stores encrypted Cloud backups for opted-in Homes on the Supporter Plan or above. It can read each backup's creation time, size, Release and Backup key generation, and nothing about the Home's contents. It issues short-lived grants for uploading and downloading an archive.

Amended by ADR-0050: a Membership routing projection carries the Membership's role, Owner or Member, signed by the Controller like the rest of the projection, so Convex can tell which Accounts' Plans entitle a Home to Cloud backup.

Amended by ADR-0055 (NEM-609): Convex keeps one Trial record per Home, holding only the Controller ID, when the Trial started and when it ends. Unlike every other record about a Home, it stays after the Home is deleted, so that deleting, restoring or registering the Home again can't get it a second Trial. It names no Account and no person. Production Convex and the Canary Convex each keep a copy. Once a Home is deleted and its spent sign-in nonces have expired, this is all either one holds under its Controller ID.

Amended by ADR-0055 (NEM-609): with an Account's Plan, Convex also keeps the subscription's billing interval, when the paid period ends, whether its payment is past due, when a canceled Plan stops, and the Plan and interval a scheduled change moves to. Prices, payments and cards stay with Polar. A deleted Account's ID is kept for three days, or until Polar confirms that its customer is gone.

Amended by ADR-0055 (NEM-610): Convex keeps which Homes an Account chose to cover with its Plan, as the Account, the Controller ID and the order. Those rows are deleted with the Home and with the Account.

Amended by ADR-0029: Convex stores an Expo push token for each phone whose Owner turned on Controller health alerts, with its Account, Controller and Access Client. It receives the type of an alert from the Controller and doesn't store it in a table. The type stays in Convex's record of scheduled functions for a few days. Convex never receives a metric value, a service name or anything about a Device.

Amended for NEM-613: Convex keeps monthly usage totals for each Home, to work out what hosting it costs. A total holds the Controller ID, the month, whether the Home was free, on a Trial or paid, and counts and bytes of Relay messages and Cloud backups. It holds no time finer than the month, no Account, Membership or Access Client, and nothing from inside an envelope. This is the one record of Relay traffic that outlives the envelopes. Totals are deleted with the Home, and after 13 months. Only an internal function reads them. They are needed to run the service, so they don't depend on the product analytics choice (ADR-0022) and are never sent to analytics.
