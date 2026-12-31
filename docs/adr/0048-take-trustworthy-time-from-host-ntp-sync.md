# Take Trustworthy time from the host's NTP sync

Status: proposed. Amended on 2026-12-30 by ADR-0054: Nemu OS ships a time sync client, so the host's NTP sync no longer depends on how an Owner set it up.

ADR-0021 pauses scheduled Automations when the Controller can't establish Trustworthy time, but it doesn't say how the Controller knows. The Controller clock is trustworthy only while the host reports that NTP has synchronized it. Core runs in a container and can't read that directly, so the Updater reads the host's sync status and reports it to Core over its existing Unix socket (ADR-0033). While the Updater can't be reached, or the host reports that the clock isn't synchronized, Core treats the clock as untrustworthy: Time triggers pause and Owners see a banner. State triggers keep running, but a time window or weekday condition can't be checked without Trustworthy time, so a run whose conditions include one is skipped as condition unavailable.

## Considered options

- **A "last known good time" floor.** Core persists the latest time it trusted and, after a power loss without NTP, accepts the clock if it isn't earlier than that. Rejected. It only proves the clock hasn't gone backwards, and a clock that's ahead would still run schedules at the wrong times.
- **Time signed by Convex or the Relay.** Rejected. Schedules would depend on the cloud, which goes against ADR-0003 and ADR-0021.

## Consequences

A Home that loses power and comes back without internet access runs no Time triggers until NTP syncs again. A Home on a LAN with a local NTP server is unaffected. The Updater socket gains a read-only clock sync request.
