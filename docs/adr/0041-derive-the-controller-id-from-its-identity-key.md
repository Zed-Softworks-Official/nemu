# Derive the Controller ID from its identity key

Status: accepted; to be implemented under NEM-215 (NEM-213 follow-ups).

A Controller ID is `nemu_` followed by 32 lowercase hex characters: the first 16 bytes of `SHA-256(lv_cat("nemu-controller-id-v1", ed25519_public_key))`. `registerController` recomputes it and refuses a key that doesn't hash to the ID, and an Access Client checks the same thing on every pairing start. Before this, the ID was 64 random bits that Convex bound to whichever key registered it first. Someone on the LAN who read a new Controller's ID from `/api/identify` while blocking its outbound traffic could register the ID with their own key and hold it for good, because a beta Controller can't rotate its key (NEM-143). Now no other key can hold a Controller's ID, and pairing clients no longer ask Convex which key an ID belongs to.

## Consequences

- The ID is derived from the Controller's **first** identity key. Key rotation (NEM-143) must keep the ID, so Convex and Access Clients have to verify a rotation chain signed by the earlier key back to the one the ID was derived from. Rotation must not mint a new ID.
- Restoring a Home restores the identity key (ADR-0013), so it keeps the Controller ID.
- The LAN hostname becomes `nemu-<32 hex>.lan.<zone>`, a 37-character DNS label.
- The change is a clean break: every install was the team's own or a tester's. Core re-derives the ID from its existing key in place, Convex deletes rows keyed by old IDs, and Access Clients re-pair.

## Considered options

- **Keep random IDs, and serve the ID and open the Claim window only after registration succeeds.** Rejected as the fix. It only shortens the window an attacker has to win, and an attacker who can block traffic can stretch that window. We ship the gate as well, as defence in depth.
- **A 64-bit hash.** Rejected. An attacker could grind keys to hit a chosen 64-bit ID.
