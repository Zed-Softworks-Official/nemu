# Cache Controller reads in a memory-only Valkey

Status: proposed.

Before its handler runs, every Controller request makes about six round trips to PostgreSQL, and most handlers then read more Home data that rarely changes. Core keeps the results of those reads in Valkey, which runs as its own container on every Controller. Valkey listens only on the host loopback, needs a password, saves nothing to disk and keeps no volume, and has a fixed memory limit. The Release pins its image and installs it with everything else (ADR-0010). The cache sits behind the request dispatcher, so requests over a Local link and over the Relay share it (ADR-0023). Convex caches nothing, because it can't read a Controller request (ADR-0001, ADR-0011).

Security and ordering decisions never come from the cache. Access Client revocations and tombstones, the replay window and counter, the Command ledger and pending Access Client approvals are always read from PostgreSQL. If Valkey answered any of them, one missed invalidation could keep a revoked Access Client working.

Everything else is kept fresh by invalidation, not by expiry. Core is the only writer to Home data while the Home runs. Every write deletes the keys it affects after its transaction commits, and every key also has a TTL as a safety net. Core clears the whole cache every time it starts. That also covers restoring a Home and an Updater rollback, since both replace PostgreSQL while Core is stopped. History is cached only for periods that have ended, and the current period always comes from PostgreSQL. A few readings that Core doesn't write itself are cached with a short TTL instead: System status, the Health trend and Cloud backup status. That TTL is the only staleness Nemu accepts. Cloud backup status also changes when Core changes the Cloud backup setting or the Home timezone, or starts or finishes a Cloud backup, so Core clears it on those writes and an Owner sees their own change on the next read.

Valkey is optional. If it's down or slow, Core reads from PostgreSQL and keeps working. Any invalidation that fails while Valkey is down sets a flag, and Core clears the whole cache when Valkey comes back.

## Considered options

- **A cache inside Core's process.** It's faster and adds no service, since Core is one process and PostgreSQL is on the same machine. Rejected in favour of Valkey, a separate cache that can be looked at, cleared and sized on its own without touching Core.
- **Caching only requests that arrive over a Local link.** Rejected. Local link and Relay requests are the same request through the same dispatcher, and splitting them would go against ADR-0023.
- **Caching revocation and tombstone checks.** Rejected, for the security reason above.

## Consequences

- Valkey holds no data that a Home backup needs, so Home backups (ADR-0013, ADR-0049) and Updater snapshots leave it out.
- Every new write path has to invalidate the keys it affects. A missed key stays stale until its TTL expires.
- Repeated queries before and inside handlers were removed first, so the reads that can't be cached aren't paying for them.
