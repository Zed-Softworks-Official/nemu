# External crypto review packet

This packet is for the outside reviewer of NEM-124. It covers what to review, the threat model, where each piece lives, the evidence that already passes, and the decisions we want challenged. Everything here describes the code at commit [`85e9801`](https://github.com/Zed-Softworks-Official/nemu/tree/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c). Line numbers and file contents may differ on later commits. The addenda at the end describe later changes: the [Controller registration format](#addendum-controller-registration-v2-nem-338) and [Local links](#addendum-local-links-and-the-signed-answer-nem-332-nem-337).

Nemu is a self-hosted smart-home **Controller** (Rust, "Core") on the home network, plus **Access Clients** (a Next.js dashboard and an Expo mobile app) that pair with it. When an Access Client is away from home it reaches the Controller through **Relay**, a mailbox in Convex, a hosted backend. The Controller is the authority for the Home. Convex only routes. The terms used here are defined in [`CONTEXT.md`](../../CONTEXT.md).

## Scope

In scope. Every item has a Rust twin in Core and a TypeScript twin in `@nemu/protocol`, except where noted:

1. **CPace pairing**: draft-irtf-cfrg-cpace, ristretto255 with SHA-512, keyed by a 6-digit Pairing code. Both sides' Ed25519 and X25519 public keys go into the associated data, with key confirmation in both directions (ADR-0037).
2. **HPKE base mode, hand-written**: RFC 9180, one suite only: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20-Poly1305.
3. **Envelope seal and open**:
   - A request is HPKE-sealed to the Controller with its clear header as AAD, and the Access Client signs it with Ed25519.
   - The response and push keys are exported from the request's HPKE context. The response binds the SHA-256 of the request as the Controller received it.
   - Pushes use the push key with the push counter as the nonce.
   - A rejected request still gets a sealed answer, through `reply_keys`.
4. **Access grant**: an EdDSA JWS the Controller issues, binding an Access Client's two public keys to its Membership.
5. **Replay window**: a 64-entry sliding window over request counters, per Access Client.
6. **Local session challenge and signed LAN refusal**: how an Access Client proves it holds its key on the home network. A refusal is signed over the client's own nonce, so nobody else can forge a "pair again".
7. **Signed Membership routing projections and signed Invitation projections**: Controller-signed facts that Convex routes on and stores.
8. **Controller session challenges**: how the Controller authenticates to Convex.
   - Convex issues a stateless nonce: expiry, 8 random bytes and a 128-bit HMAC-SHA256 tag over both and the Controller ID.
   - The Controller signs it with its Ed25519 identity key, to register (binding the Controller ID to that key on first use) or to get a session JWT.
   - The nonce code is TypeScript only, in Convex.
9. **Ed25519 strictness on both sides**:
   - Rust uses `verify_strict`.
   - TypeScript uses hand-written cofactorless verification with the same rules.
   - Both refuse weak keys: small-order, torsion and non-canonical.

Out of scope:
- TLS. Pairing doesn't depend on it, by design (ADR-0037).
- The LAN certificate issuance flow (NEM-122). A design note is under "Known decisions".
- Clerk Account authentication.
- The Controller session JWT itself: ES256 through `jose`, validated by Convex.
- Matter and Zigbee.
- Device firmware.
- Denial of service against Convex.
- Host OS hardening.
- Physical attacks on the Controller.
- Key storage on the clients beyond how it's described below.

## Threat model

Drawn from ADR-0001, ADR-0005, ADR-0009, ADR-0011, ADR-0037 and the privacy rule in [`AGENTS.md`](../../AGENTS.md).

**Convex, or anyone who can read or write it** (operator, breach, subpoena).
- Can see:
  - Relay envelope clear headers: Controller ID, identity epoch, Access Client ID, request ID, counter, expiry.
  - Ciphertexts and signatures.
  - Signed projections: Account ID, Access Client IDs, and the invitee's email.
  - Controller public keys.
  - Certificate chains and CSRs.
- Must not be able to:
  - read or forge Commands, Device state or results;
  - make a client accept a forged response or push;
  - add itself or an Account to a Home;
  - make anyone an Owner;
  - impersonate a Controller to Access Clients;
  - learn any private key.
- Can deny service and drop or delay messages. That's accepted.

**Someone on the home Wi‑Fi**, active man in the middle included.
- Can see and alter all LAN traffic, including plain HTTP pairing.
- Must not be able to:
  - pair with the Controller without the Pairing code;
  - learn the code offline from a recorded exchange;
  - get better than one online guess per pairing attempt;
  - make a client drop its keys with a forged refusal.

**A stolen or revoked phone.**
- Holds its own Access Client keys.
- After revocation, a tombstone holds its ID and public keys. It must then be refused over LAN and Relay, and must not get a Relay message routed or opened. Before revocation it can do what its Membership allows, which is accepted.

**Someone who records Relay traffic.**
- Must not be able to decrypt it later.
- Must not be able to replay a request, either to a running Controller or one restarted from its database.
- Must not be able to get a retried write run twice; a retry gets the stored outcome.

**Someone who knows a Controller ID.** Controller IDs are public: they appear in the LAN hostname.
- Must not be able to:
  - register their own key for that ID;
  - get a Controller session for it;
  - publish projections for it;
  - order a certificate for its hostname;
  - use up its challenges.

## Code map

Links are fixed at commit `85e9801`. Core paths are under `platform/core/src/relay_crypto/`, TypeScript paths under `packages/protocol/src/relay-crypto/`.

| Item | Rust (Core) | TypeScript (`@nemu/protocol`) |
| --- | --- | --- |
| Wire helpers (`lv_cat`, base64url) | [`wire.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/wire.rs) | [`bytes.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/bytes.ts) |
| CPace | [`cpace.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/cpace.rs): `calculate_generator`, `scalar_mult_vfy`, `isk_ir`, `confirmation_tag`, `Initiator`, `Responder` | [`cpace.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/cpace.ts): `calculateGenerator`, `scalarMultVfy`, `iskIr`, `confirmationTag`, `CpaceInitiator`, `CpaceResponder` |
| HPKE | [`hpke.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/hpke.rs): `setup_base_sender`, `setup_base_receiver`, `Context::{seal, open, export}`, `derive_key_pair` | [`hpke.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/hpke.ts): `setupBaseSender`, `setupBaseReceiver`, `HpkeContext`, `deriveKeyPair`, `acceptableEncryptionKey` |
| Envelopes | [`envelope.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/envelope.rs): `seal_request`, `open_request`, `request_digest`, `reply_keys`, `seal_response`, `open_response`, `seal_push`, `open_push` | [`envelope.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/envelope.ts): same names in camelCase |
| Access grant | [`grant.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/grant.rs): `issue_grant`, `verify_grant` | [`grant.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/grant.ts): `issueGrant`, `verifyGrant` |
| Replay window | [`replay.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/replay.rs): `ReplayWindow::accept` | [`replay.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/replay.ts): `acceptCounter` |
| Local session and LAN refusal; key checks | [`session.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/session.rs): `verify_challenge`, `sign_refusal`, `acceptable_signing_key`, `acceptable_encryption_key` | [`session.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/session.ts): `signLocalSessionChallenge`, `verifyLanRefusal` |
| Membership routing projection | [`projection.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/projection.rs): `sign_projection` | [`projection.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/projection.ts): `verifyMembershipProjection`, `supersedesProjection` |
| Invitation projection | [`invitation.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/invitation.rs): `sign_invitation` | [`invitation.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/invitation.ts): `verifyInvitationProjection` |
| Controller challenge signatures | [`controller_auth.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay_crypto/controller_auth.rs): `sign_registration`, `sign_session` | [`controller-auth.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/controller-auth.ts): `verifyControllerRegistration`, `verifyControllerSession` |
| Ed25519 strictness | `ed25519_dalek::VerifyingKey::verify_strict` at each call site | [`signing.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/signing.ts): `ed25519Verify`, `acceptableSigningKey` |

Where the primitives are used:

- **Pairing on the Controller.** [`platform/core/src/pairing/exchange.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/pairing/exchange.rs) runs CPace and enforces the attempt limits. [`pairing/codes.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/pairing/codes.rs) handles code expiry, and [`pairing/local_sessions.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/pairing/local_sessions.rs) the Local session nonces.
- **Relay on the Controller.** [`platform/core/src/relay/handler.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay/handler.rs) opens requests, checks tombstones and the replay window, and stores outcomes for retries.
- **The Controller's side of Convex authentication.** [`platform/core/src/registration.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/registration.rs), in `ControllerSessions`.
- **Convex's side of the Controller challenge.** [`packages/cloud/src/lib/controllerChallenge.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/lib/controllerChallenge.ts) holds `issueNonce`, `checkNonce` and `spendNonce`. [`packages/cloud/src/functions/controllers.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/controllers.ts) holds `registerController`, `acceptSessionChallenge` and the HTTP actions.
- **Convex's projection checks.** [`packages/cloud/src/lib/membershipRoutes.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/lib/membershipRoutes.ts) and [`lib/invitations.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/lib/invitations.ts). [`functions/relay.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/relay.ts) routes Relay on the projections.

## Evidence

**Shared wire vectors.** [`packages/protocol/testdata/relay-crypto/vectors.json`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/testdata/relay-crypto/vectors.json) is generated by [`build-vectors.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/protocol/src/relay-crypto/build-vectors.ts). Both implementations rebuild every vector from fixed inputs and must produce the same bytes. Each vector also comes with rejections that must fail. The vectors cover:
- HPKE RFC 9180 A.2.1, which is the matching suite, ChaCha20-Poly1305.
- CPace draft B.3, the ristretto255 vectors.
- A full pairing transcript and its rejections.
- Sealed requests, responses and pushes.
- Access grants.
- Membership and Invitation projections.
- Local session challenges and LAN refusals.
- Controller registration and session challenges.
- Ed25519 and X25519 edge cases: small-order points, non-canonical encodings, and S ≥ L.

To run them:

```bash
pnpm --filter @nemu/protocol test         # TypeScript: vectors.test.ts and the rest (291 tests)
cd platform/core && cargo test relay_crypto   # Rust: relay_crypto::vectors and unit tests
```

To regenerate the vectors after a deliberate change to the wire format, run `NEMU_WRITE_VECTORS=1 pnpm --filter @nemu/protocol test`, then run Core's tests again.

**Behavior tests.**
- **Pairing, Local sessions, Relay handling and the outboxes (Core):**
  - [`api/local_access_tests.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/api/local_access_tests.rs)
  - [`relay/handler_tests.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/relay/handler_tests.rs)
  - [`api/routing_tests.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/api/routing_tests.rs)
  - [`api/invitation_tests.rs`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/platform/core/src/api/invitation_tests.rs)

  These need PostgreSQL: run `cargo test -- --include-ignored` with `CAPABILITY_TEST_DATABASE_URL` set.
- **Convex checks:**
  - [`controllerAuth.test.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/controllerAuth.test.ts) covers nonce reuse and expiry, forged nonces, key binding and session-only endpoints.
  - [`membershipRoutes.test.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/membershipRoutes.test.ts), [`invitations.test.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/invitations.test.ts) and [`relay.test.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/relay.test.ts) cover the projections and Relay routing.
  - [`privacy.test.ts`](https://github.com/Zed-Softworks-Official/nemu/blob/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c/packages/cloud/src/functions/privacy.test.ts) lists every field Convex may store.

  Run them with `pnpm --filter @nemu/cloud test`.

## Known decisions and open questions

**Decisions we want reviewed, not just accepted:**

- **CPace is our own code** (ADR-0037).
  - We found no maintained, reviewed CPace library for both Rust and JS that implements the same suite.
  - It runs on `curve25519-dalek` in Rust and `@noble/curves` in TypeScript.
  - It is checked against the draft's vectors and against each other.
  - A 6-digit code gives one online guess per attempt. The Controller allows 5 attempts per code (`MAX_PAIRING_ATTEMPTS`), and a code expires after 5 minutes (`PAIRING_CODE_TTL_MINUTES`). Recovery Key pairing allows 5 attempts per hour (`MAX_RECOVERY_ATTEMPTS`, `RECOVERY_WINDOW`).
- **HPKE is hand-written for one suite.** That keeps the same bytes on Hermes (React Native) with no WASM. The response and push keys are exported from the request's context, under distinct labels.
- **Strict Ed25519 everywhere.** TypeScript reimplements `verify_strict`'s rules, because noble's cofactored check would accept signatures Core refuses. Keys must be canonical, prime-order and not small-order.
- **Rejected requests are answered.** The answer is sealed and signed under keys from the request's encapsulation alone (`reply_keys`). The response binds the request digest, so it can't be mistaken for the answer to a different request.
- **Controller challenge nonces are stateless.** The nonce MAC key is derived from the Controller session signing key by SHA-256 with a label. Spent nonces are recorded until they expire, at most 60 seconds. The MAC is HMAC-SHA256 truncated to 16 bytes.
- **A Controller ID is bound to its key on first use.** There's no key rotation in beta; a new key means a new Controller identity (NEM-143). Controller IDs carry 64 random bits.
- **Projections and freshness.** Projections are ordered by identity epoch, then sequence. A restored Home (a new epoch) wins whatever its sequence.

**No hardware-backed keys:**
- Web clients use non-extractable Web Crypto Ed25519 and X25519 keys in IndexedDB.
- Mobile uses `expo-secure-store`, so the OS keystore protects the stored key bytes, but the crypto runs in JS.
- The Controller's identity key is in its PostgreSQL database.

**Open questions:**
- Is the attempt limit enough for a 6-digit code, given that a code can be reissued?
- Is truncating the response and push key export, and the nonce MAC, to their lengths sound?
- Are there gaps in replay protection across a Controller restore? The identity epoch rises on restore; NEM-147 tracks that.
- Should Invitation projections carry an expiry?

**LAN certificates (out of scope, for context).** The Controller makes a P-256 key and sends Convex a CSR. Convex orders the certificate through ACME DNS-01 and never sees the key (NEM-122). Pairing doesn't trust this certificate.

## Addendum: Controller registration v2 (NEM-338)

ADR-0044 replaces LAN certificates with Local links, so Convex no longer holds a Controller's LAN address, LAN hostname, certificate, CSR or ACME account. This addendum describes the one change that affects item 8 of the scope.

**The format.** The registration signature now covers:

```
lv_cat("nemu-controller-register-v2", controllerId, publicKey, name, nonce)
```

Version 1 also signed the Controller's LAN address, between `name` and `nonce`. Nothing else about the challenge changed: the nonce, its MAC, its expiry, its single use, the session signature (`nemu-controller-session-v1`) and the binding of a Controller ID to the key it was derived from (ADR-0041).

**Why a new label.** Dropping a field changes how the signed bytes split into parts, and the label makes the change explicit. A version 1 signature can't verify as version 2, and the reverse is also true. Convex accepts only version 2, so a Controller must upgrade to register. There is no compatibility mode (ADR-0044).

**What Convex keeps.** A registration stores the Controller ID, its public key, its name and when it registered. The response holds only the Controller session: `{ ok, token, expiresAt }`. Convex ignores any `lanIp` or `lanHostname` in the body and never stores either. `migrations:clearLanTlsFields` clears the fields that older registrations and certificate orders wrote, including the legacy `tlsKeyPem` (NEM-148). These fields stay optional in the schema until the migration has run in every deployment.

**Threat model.** A Controller ID no longer appears in a LAN hostname, but it's still public: it appears in Relay headers, claim links and the "on your network" listing. The bullet "order a certificate for its hostname" no longer applies, because no certificate is ordered. The LAN certificates note under "Known decisions" is also obsolete.

**Code.**

| | Rust | TypeScript |
| --- | --- | --- |
| Signed bytes | `platform/home/src/relay_crypto/controller_auth.rs`: `registration_message` | `packages/protocol/src/relay-crypto/controller-auth.ts`: `controllerRegistrationMessage` |
| Sender and verifier | `platform/relay/src/registration.rs`: `register_with_convex` | `packages/cloud/src/functions/controllers.ts`: `registerController`, `registerHttp` |

**Evidence.**

- The shared vectors in `packages/protocol/testdata/relay-crypto/vectors.json` carry the version 2 registration. They also carry two rejections that Rust and TypeScript must both refuse: a version 1 signature over a LAN address, and a registration whose name was rewritten. The version 1 signature in the vectors is byte-identical to the signature the version 1 vectors carried, so the builder reproduces the old format exactly.
- `packages/cloud/src/functions/controllerAuth.test.ts` (`convex-test`) shows Convex refusing a version 1 registration and storing and answering no LAN address.
- `packages/cloud/src/functions/privacy.test.ts` fails if any Convex function other than the clearing migration names a LAN address, LAN hostname, certificate or ACME field, or if a certificate route answers.

## Addendum: Local links and the signed answer (NEM-332, NEM-337)

ADR-0044 also changes how an Access Client reaches the Controller at home, which affects items 6 and 3 of the scope.

**Item 6 is retired.** Local sessions, their challenge and the signed LAN refusal are gone from both languages, along with the Access Client HTTP API. On every path an Access Client now sends the same sealed, signed request (item 3). A pairing handshake from a client that has no Access grant yet isn't sealed, and is still signed by the Controller as before.

**New: the signed Local link answer.** A browser reaches Core over a WebRTC data channel. It posts its offer through a short-lived Convex mailbox, and Core signs its answer with its Ed25519 identity key:

```
lv_cat("nemu-local-link-answer-v1", controllerId, publicKey, offer, answer, fingerprint)
```

`offer` is the browser's offer exactly as posted, `answer` the whole answer SDP, and `fingerprint` the answer's DTLS fingerprint. Before it trusts the channel, the browser checks that the Controller ID is the one it expected, that the key derives that ID (ADR-0041), that the signature verifies, and that the SDP carries only the signed fingerprint. The DTLS handshake then binds the channel to that fingerprint, so a host that relays or rewrites the answer can't sit in the middle. Core signs the Updater's answer for the browser's second link (ADR-0043) the same way: each signature binds a different offer, so one answer can't stand in for the other.

**Presence.** A request counts as arriving on a Local link only while the link's selected ICE route is between LAN host addresses, and no STUN or TURN server can be configured. The app's WebSocket counts as a Local link only from a private, link-local, ULA or loopback address.

**Code.** Rust: `platform/home/src/relay_crypto/local_link_answer.rs`. TypeScript: `packages/protocol/src/relay-crypto/local-link-answer.ts` (`signLocalLinkAnswer`, `verifyLocalLinkAnswer`). The route rule is in `platform/local-link/src/route.rs`.

**Evidence.** Shared vectors in `packages/protocol/testdata/relay-crypto/local-link-answers.json`, checked by both languages, including a tampered answer and a wrong Controller ID.

## Addendum: Channel handoff (NEM-371, NEM-379)

ADR-0046 adds a pairing authority: a paired Access Client approves a new Access Client for its own Membership on the other channel's dashboard (`app.nemu.sh` ↔ `canary.nemu.sh`), over a Local link or Relay.

**Request.** The approver sends the sealed, signed request `approveChannelHandoff` (item 3) carrying the new client's public keys and its `nemu-pairing` token. Core refuses it unless the approver is an active Access Client of an active Membership and the token verifies and names the approver's own Account. The Access grant binds only the new client's keys.

**Origin.** Core cannot tell which dashboard origin sent the request. The rule that a handoff targets only the other channel's dashboard is enforced by the dashboards; Core enforces the active approver and the same Account and Membership, and stores the request's `dashboard` value only as the Access Client's label.

**Consent.** The `nemu-pairing` token is a plain Clerk token bound to neither the Controller nor the offered keys, so a stolen session could build an offer for its own keys. The approving dashboard approves without asking only when its own tab started the handoff (a one-time, per-Home `sessionStorage` marker on its origin); otherwise the user must press Pair.

**New: the signed Controller encryption key.** The new dashboard never talks to Core before it holds a grant; the grant comes back through the approver's top-level navigation. So the reply carries Core's encryption key signed with its Ed25519 identity key:

```
lv_cat("nemu-controller-encryption-key-v1", controllerId, identityKey, encryptionKey)
```

Before saving anything, the new dashboard checks that the identity key derives the Controller ID it expected (ADR-0041), that the signature verifies, and that the grant names its own keys. An approver can't substitute an encryption key Core did not sign.

**Code.** Rust: `platform/home/src/relay_crypto/controller_encryption_key.rs`, used by `platform/home/src/pairing/channel_handoff.rs`. TypeScript: `packages/protocol/src/relay-crypto/controller-encryption-key.ts`, checked in `collectChannelHandoff` (`packages/controller`).

**Evidence.** Shared vectors in `packages/protocol/testdata/relay-crypto/vectors.json`: one signed key and four rejections, checked by both languages. The Core LAN tests (`channel_handoff_tests`) cover a swapped key and a wrong identity key.
