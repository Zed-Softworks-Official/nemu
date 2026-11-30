# Crypto review, 30 November 2026 (NEM-124)

This is a review of the code the [review packet](crypto-review-packet.md) describes, read at commit `e2f038a` on `canary`. It was done by Claude, an AI model, working in the repository. It is not the review by a qualified person outside the team that NEM-124 asks for, and it does not replace one. Use it to fix what it found first, and hand it to the outside reviewer with the packet.

One finding is High and is fixed in the same change as this report. Three are Medium and open. The rest are Low or notes.

## What was read

Read in full, Rust and TypeScript twins compared line by line:

- CPace, HPKE, the envelope seal and open, strict Ed25519, the key acceptability checks, the wire helpers.
- The Relay request handler and the capability watches (`platform/relay`).
- CPace recovery pairing, the signed pairing run, and Local session challenges (`platform/home/src/pairing`).
- Access grants, the replay window, projections, Invitations and Controller challenge signatures, with their Convex callers (`packages/cloud`).

Not read, or only skimmed: `pairing/claim.rs`, `pairing/approvals.rs`, `platform/relay/src/registration.rs`, client key storage, the ACME and LAN DNS code in Convex, and the mobile and dashboard apps beyond the Relay transport.

The packet is out of date in three places. Core's crypto moved from `platform/core/src/relay_crypto` to `platform/home/src/relay_crypto`. CPace no longer runs on a 6-digit Pairing code: it now serves Recovery Key recovery only. And the packet doesn't mention ADR-0039, which replaced the code with a signed pairing run and changed the threat model (finding 2).

## Findings

### 1. High, fixed: a refusal gave away the response it followed

**Where:** `seal_response` in `envelope.rs` and `envelope.ts`; `reply_without_opening` in `platform/relay/src/handler.rs`.

The response key comes from the request's HPKE encapsulation alone, and every response was sealed under that key with nonce 0. The Controller answers a request once, then answers each later delivery of the same request with a refusal (`replayed`, or `request_expired` once it's late), sealed under the same key and the same nonce.

Convex holds the mailbox, so it can deliver a request twice. It then has two ciphertexts under one keystream, and it can guess the refusal's text: a fixed message and a counter it sees in clear headers. XOR-ing the two gives it the start of the real response, as long as the refusal is. That is Device state and Command results, which Convex must never read. The Ed25519 signature still stopped forged responses.

**Fix:** each response is sealed under a fresh random 12-byte nonce, sent in front of the ciphertext and covered by the signature. The response label moved to `nemu-relay-response-v3`, so old and new builds refuse each other's responses instead of misreading them. The JSON shape didn't change, so Convex needed no change. A test in `envelope.rs` runs the attack and failed before the fix; the shared vectors carry the new format.

**Rollout:** the Controller, the dashboard and the mobile app must all move to the new format together. A client on the old format can't open a new Controller's Relay responses.

Pushes are not affected: each push uses its own counter as the nonce, a watch's request can be opened only once, and a restored Controller refuses requests from the old identity epoch.

### 2. Medium, open: Convex names the key a pairing client trusts, and holds the token that pairs

**Where:** `verifyPairingStart` in `local-pairing.ts`, `getByControllerId` in `controllers.ts`, `account_proof.rs`.

In the signed pairing run, the Access Client accepts the Controller's start only if its identity key equals the one Convex returns for that Controller ID. That value is an unsigned row. ADR-0039 says it comes from "the signed Membership routing projection", but the projection carries no key.

The client then seals its Clerk session token to the Controller. That token is the `convex`-audience token, the same one the client sends Convex on every call. So anyone who can read or write Convex, and who is also on the home network, can:

- answer a pairing run as the Controller and have the client pin the wrong keys, or
- take an Owner's token and pair their own Access Client with the real Controller. No approval is needed for an Owner (NEM-193).

ADR-0039 accepts "a compromised Convex and access to the LAN" for impersonation, and "a stolen Owner session plus LAN access" for pairing. The packet's threat model still says Convex can't add itself to a Home or impersonate a Controller, with no LAN condition. Either the ADR's bar is the real one and the packet should say so, or the gap should be closed.

**Suggested fix:** use a separate Clerk token template for pairing, with its own audience, so Convex never holds a token the Controller would accept. Carry the Controller's identity key in the signed projection, so a client that already knows the Home can check it. Then update the packet's threat model to match ADR-0039.

### 3. Medium, open: a Controller ID can be registered by someone else first

**Where:** `registerController` in `controllers.ts`, `/api/identify` in `platform/api`.

A Controller ID is 64 random bits with no tie to the key, and Convex binds it to whichever key registers it first. `/api/identify` gives the ID to anyone on the LAN without authentication. Someone on the LAN who blocks a new Controller's outbound traffic at first boot can read its ID and register it with their own key. The real Controller then gets `key_mismatch` on every attempt, and there is no rotation in beta (NEM-143). The attacker holds that ID's sessions, projections and certificate orders, and its key is the one clients check a pairing start against.

**Suggested fix:** derive the ID from the identity key (a truncated hash, more than 64 bits) and have Convex check it at registration. Until then, don't serve the ID or open the Claim window before registration has succeeded.

### 4. Medium, open: one odd email address stops the Invitation outbox

**Where:** `invitation.ts`, `invitation.rs`, `pairing/members.rs`, `pairing/outbox.rs`, `platform/relay/src/outbox_sink.rs`.

Rust and JavaScript disagree on what counts as whitespace. U+FEFF is whitespace in JavaScript and not in Rust; U+0085 is the reverse. An Owner who pastes an address containing U+FEFF gets an Invitation that Core signs and Convex refuses as malformed. The sink retries every refusal and the outbox stops at its first failure, so no later Invitation change, including a revocation, reaches Convex.

**Suggested fix:** one explicit rule on both sides, with a shared rejection vector, and have the sink drop a permanently malformed item with a warning.

### Low

5. **No upper bound on `expiresAt`.** The Controller refuses late requests but accepts any expiry the client signed. Clients set a short one today. A cap on the Controller, such as five minutes ahead, would stop a held request being delivered much later if a client ever sets a long one.
6. **Recovery Key attempts live in memory, and count for the whole Home.** A restart resets the five attempts an hour. Any signed-in Account on the LAN can use them up and lock an Owner out of recovery for that hour. Nothing writes a Recovery Key yet, so its strength can't be judged; it needs enough entropy that five guesses an hour is hopeless.
7. **A Controller challenge nonce can be spent after it expires.** `spendNonce` doesn't check the expiry again, and cleanup deletes spent rows as soon as they expire. Two requests in the same few milliseconds around expiry could both spend one nonce. Check the expiry inside `spendNonce`.
8. **The grant's JWS header and claims aren't pinned.** Both verifiers accept extra header members and unknown claims, and they parse duplicate keys and `1.0` differently. Not exploitable without the Controller's key. Compare the header to the one constant encoding and use strict objects.
9. **The Controller's public key is stored as the string it was sent.** A non-canonical base64 encoding is kept as is, and the client's strict decoder then refuses it, so pairing fails. Store the canonical encoding of the 32 bytes.
10. **Anyone can register a Controller and name any Account or email.** The victim sees spam rows in their Controller and Invitation lists, which are capped and unpaginated, so real entries can be pushed out. No access to a real Home follows.
11. **Refusals before the signature check tell Convex an Access Client's status.** A made-up request for any Access Client ID gets a signed `unknown_access_client` or `tombstoned_access_client`, or silence if the client is active. The refusal is bound to the made-up request, so it can't be passed off to the real client.

### Notes

- **Timing.** The TypeScript side runs on `BigInt` and JavaScript byte loops, which are not constant-time. The secrets involved are one-use scalars and HPKE keys, and an attacker would need precise timing of a client device. This is the usual limit of crypto in JavaScript.
- **No zeroization.** CPace scalars, the ISK, HPKE context keys and request keys aren't wiped on drop in Rust.
- **Strictness asymmetry.** Rust's `verify_strict` accepts a public key with a torsion part; the TypeScript verifier refuses it. This is safe because Core checks every Access Client key with `acceptable_signing_key` before binding it, in both pairing flows.
- **`lv_split` accepts padded length prefixes** on both sides, identically. The raw bytes go into the transcript, so nothing follows from it.
- **Lone surrogates.** `utf8Encode` throws `TypeError` inside the zod checks, so a string with a lone surrogate gives an unexpected exception instead of `malformed`.
- **HPKE sequence overflow isn't checked.** Each context seals one message, so it can't be reached.
- **Projections and Invitations carry no issue time or expiry.** Convex can show an older projection from the same epoch. The Controller still decides.
- **A legacy `tlsKeyPem` field is still in the Convex schema.** It is described as no longer written. It should go, given privacy rule 4.

## What held up

- **CPace** matches the draft: generator string and padding, ISK, transcript order, key confirmation, identity and invalid-point rejection on both sides. Both parties' keys are in the associated data under different labels, so a reflected message fails. The Controller counts a guess before it sends its confirmation tag, which is the point where a guesser learns the answer.
- **HPKE** matches RFC 9180 for the one suite: labeled extract and expand, `DeriveKeyPair`, the KEM context, the key schedule and nonce computation. All-zero shared secrets are refused.
- **Strict Ed25519** in TypeScript matches `verify_strict`: canonical `S`, small-order `R` and `A` refused, cofactorless equation compared on bytes.
- **Signing labels** are all distinct, and no two message shapes the Controller key signs can collide.
- **Requests**: checks run before decryption and in the same order on both sides; the replay window is persisted before the action runs; a write's retry returns the stored outcome.
- **Replay window**: the twins agree at every edge, and the TypeScript side uses `BigInt`, not 32-bit operations.
- **Controller challenge nonces**: the MAC covers the Controller ID, expiry and random bytes, is compared in constant time, and is spent atomically.

## The packet's open questions

- **Is the attempt limit enough for a 6-digit code?** The code is gone. For the Recovery Key the limit is fine if the key has high entropy; see Low 6.
- **Is truncating the exports and the nonce MAC sound?** Yes. The response and push keys are full 32-byte exports under distinct labels, and a 128-bit MAC is ample for a nonce that only buys what the challenge endpoint gives anyone.
- **Gaps in replay protection across a restore?** None found, provided the identity epoch always rises on restore (NEM-147). Push counters restart with each watch, which is safe for the same reason.
- **Should Invitation projections carry an expiry?** Yes, and an issue time on both kinds of projection.
