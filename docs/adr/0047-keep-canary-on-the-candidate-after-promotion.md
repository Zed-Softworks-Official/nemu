# Keep Canary on the candidate after promotion

Status: accepted.

This amends ADR-0035: promotion moves Stable only.

Under ADR-0035, promoting `0.1.9-canary.3` also moved the Canary manifest and `:canary` to `0.1.9`. That is the same build under a plain version, and `0.1.9` ranks above `0.1.9-canary.3`, so every Canary Home was offered an update that only restarted it. The two channels should stay distinct: Canary serves candidates, and Stable serves promoted and Hotfix Releases.

Promotion now writes the Stable manifest and `:latest`, and nothing on Canary. A Canary Home stays on the candidate until the next cut, which takes the next target above the promoted version as before. A retried promotion moves Stable only, too.

## Considered options

- **Have the Updater skip a Release whose build matches the installed one.** Rejected: it needs every Home to run the new Updater first, and a Home's version would differ from the one its channel serves.
- **Keep ADR-0035 and label the update as a renamed build.** Rejected: Canary Homes would still restart for an identical build.

## Consequences

A Canary Home never runs a plain Platform version that came from a promotion. Canary manifests written by earlier promotions stay until the next Canary cut replaces them.
