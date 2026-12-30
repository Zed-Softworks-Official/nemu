# `@nemu/protocol`

Shared wire types for the controller API (REST, WebSocket, and relay envelopes).
The package has no React or Convex dependencies. It uses TypeScript and Zod.

## Numeric capabilities

A Capability reading is a fixed-point value: `value / 10 ** scale` in the
Capability's canonical unit (`W`, `Wh`, `V` or `A`). `value` must be a safe
integer, and `scale` ranges from 0 through 9. `numericCapabilityValueSchema`
names the constraint revision that defines its scale.
`capabilityConstraintRevisionSchema` defines that revision: inclusive bounds,
resolution, freshness limit, History admission rate and optional accuracy.
Each revision declares when it was introduced and when it takes effect, so it
cannot change earlier observations. Command payloads still use
`deviceStateSchema`.
