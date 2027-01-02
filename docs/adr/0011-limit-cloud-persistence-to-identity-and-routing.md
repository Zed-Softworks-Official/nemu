# Limit cloud persistence to identity and routing

Convex may persist identity, Membership routing projections, Controller public identity, and invitations. It may later store an opaque encrypted Home backup after an Owner explicitly enables cloud backup, but Convex never receives the backup key and does not expose the archive as a Home model or History. Relay envelopes and their traffic metadata expire quickly. Cloud logs exclude envelope contents, Device identifiers, Commands, and Device state.

Amended by ADR-0044: Convex no longer keeps ACME records, because the Controller has no LAN certificate. It holds short-lived Local link setup offers, which are traffic metadata like Relay envelopes, and an unclaimed Controller's public network only while its Claim window is open.

Amended by ADR-0050: Convex stores encrypted Cloud backups for opted-in Homes on the Supporter Plan or above. It can read each backup's creation time, size, Release and Backup key generation, and nothing about the Home's contents. It issues short-lived grants for uploading and downloading an archive.

Amended by ADR-0050: a Membership routing projection carries the Membership's role, Owner or Member, signed by the Controller like the rest of the projection, so Convex can tell which Accounts' Plans entitle a Home to Cloud backup.

Amended by ADR-0029: Convex stores an Expo push token for each phone whose Owner turned on Controller health alerts, with its Account, Controller and Access Client. It receives the type of an alert from the Controller and doesn't store it in a table. The type stays in Convex's record of scheduled functions for a few days. Convex never receives a metric value, a service name or anything about a Device.
