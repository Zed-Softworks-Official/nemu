# External crypto review packet

This packet is for the outside reviewer of NEM-124. It covers what to review, the threat model, where each piece lives, the evidence that already passes, and the decisions we want challenged. Everything here describes the code at commit [`85e9801`](https://github.com/Zed-Softworks-Official/nemu/tree/85e9801a5b506c6f2fbc9f7cb58ca391cf9d769c). Line numbers and file contents may differ on later commits. The addenda at the end describe later changes: the [Controller registration format](#addendum-controller-registration-v2-nem-338), [Local links](#addendum-local-links-and-the-signed-answer-nem-332-nem-337), [Channel handoff](#addendum-channel-handoff-nem-371-nem-379), [the Recovery Key and the Backup key](#addendum-the-recovery-key-and-the-backup-key-nem-145-nem-461), [retiring a replaced Controller instance](#addendum-retiring-the-controller-instance-a-restore-replaced-nem-147) and [signing Home backups](#addendum-signing-home-backups-and-restoring-them-as-untrusted-input-nem-144).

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

## Addendum: the Recovery Key and the Backup key (NEM-145, NEM-461)

ADR-0012 and ADR-0050 add two keys the review should cover. The **Recovery Key** is the Owner's offline secret: it authorizes a new Owner Access Client when every Access Client is lost, and it unwraps the Home's Backup key when no Owner device is left. The **Backup key** is the X25519 key pair every Home backup is encrypted to.

**The Recovery Key.** 160 random bits from the OS RNG, shown to the Owner once as 32 Crockford base32 characters in groups of four. Two keys come from it by HKDF-SHA256, with salt `nemu-recovery-key-v1` and the 20 key bytes as input key material:

| Derivation | `info` | Use | What the Controller keeps |
| --- | --- | --- | --- |
| Owner recovery | `nemu-recovery-key-owner-recovery-v1` | The CPace password of a Recovery Key recovery run, in place of the Pairing code. The Access Client derives it from the typed key, so the Recovery Key never crosses the wire. Core compares a typed key against it in constant time. | The 32-byte derivation itself, in the `settings` table (`owner_recovery_secret`). |
| Backup-key wrap | `nemu-recovery-key-backup-wrap-v1` | The IKM of RFC 9180 `DeriveKeyPair` for an X25519 key pair the Backup key is wrapped to. | Only the public half (`recovery_wrap_public_key`). |

A recovery run allows 5 attempts per hour (`MAX_RECOVERY_ATTEMPTS`, `RECOVERY_WINDOW`). The Recovery Key isn't a password, so it has no slow hash: 160 random bits can't be guessed offline.

**Carrying the Recovery Key to the first Owner.** Core makes the Recovery Key inside the First-Owner claim's transaction and sends it once, in the claim's pair reply. A Local link's handshakes aren't sealed (see the Local links addendum), so the reply encrypts it under a key both sides export from the pair request's HPKE context (exporter context `nemu-first-owner-recovery-key-v1`, 32 bytes). The AEAD is ChaCha20-Poly1305 with a zero nonce, since the key is used once, and the AAD is:

```
lv_cat("nemu-first-owner-recovery-key-payload-v1", controllerId, accessClientId)
```

Only the Access Client that sealed the pair request and the Controller hold the exported key. Core never stores the reply: a retry is told the key was already sent, and an Owner who lost it replaces the Recovery Key over a Local link.

**The Backup key.** Each generation is an X25519 key pair from the OS RNG. Core keeps every generation's private half in its database, so a Controller with its identity intact restores its own backups. Owner Access Clients fetch the current generation whenever they connect, on a Local link or over the Relay, whose envelopes Convex can't open (see the backup archive addendum). Core makes the next generation in the same transaction that ends an Owner Membership, demotes an Owner or revokes an Owner Access Client.

**The Backup key's wrap under the Recovery Key.** Each generation's private key is wrapped to the public half of the Backup-key-wrap derivation, with HPKE base mode (the item 2 suite) and `info` `nemu-backup-key-wrap-v1`. The single sealed message has the wrap context as its AAD:

```
lv_cat("nemu-backup-key-v1", controllerId, u32be(generation))
```

The wrap is `enc || ciphertext`. Core wraps each new generation as it makes it. Replacing the Recovery Key makes a new generation in the same transaction, wrapped to the new Recovery Key, so the old Recovery Key never opens a backup made after it was replaced. Older generations keep their old wraps, so backups made before still open with the old Recovery Key. To restore onto new or wiped hardware, Core unwraps with a Recovery Key an Owner types, then checks the unwrapped key against the backup's recorded public key before using it.

**What the Controller can open.** Nothing Core keeps derives the Recovery Key or the wrap's private half, so a copy of Core's database can't unwrap a Backup key wrap. It doesn't need to: Core keeps every Backup key generation in the same database.

**Restore a Home's key (NEM-146).** Restoring onto an unclaimed Controller runs in its Claim window over a Local link, with no Access grant to seal requests under. The client takes a signed pairing start, verifies it against the Controller ID it discovered, and seals the Backup key or the typed Recovery Key to the start's encryption key with HPKE base mode (the item 2 suite), `info` `nemu-restore-key-v1`, and the start message (the bytes the start's signature covers) as AAD. The plaintext is `lv_cat("nemu-restore-key-payload-v1", nonce, kind, key)`, where `nonce` is the start's and `kind` is `backupKey` or `recoveryKey`. The run is consumed when the key opens. A local backup's file and a restore's file travel over the Local link in pieces under the ordinary sealed requests; Core refuses all of them over the Relay.

**Code.**

| | Rust | TypeScript |
| --- | --- | --- |
| Encoding, derivations, the wrap, the first-Owner seal | `platform/home/src/relay_crypto/recovery_key.rs` | `packages/protocol/src/relay-crypto/recovery-key.ts` (`parseRecoveryKey`, `formatRecoveryKey`, `ownerRecoverySecret`, `sealFirstOwnerRecoveryKey`, `openFirstOwnerRecoveryKey`). No wrap: Access Clients never unwrap. |
| The exported reply key | `platform/home/src/relay_crypto/local_pairing.rs`: `seal_keeping_reply_key_with_ikm`, `open_keeping_reply_key` | `packages/protocol/src/relay-crypto/local-pairing.ts`: `sealPairRequestKeepingReplyKey`, `openPairRequestKeepingReplyKey` |
| What Core keeps, replacing the Recovery Key | `platform/home/src/pairing/recovery_key.rs` | |
| Backup key generations, wraps, the restore-key rule | `platform/home/src/backup_key.rs`: `create_next_on`, `wrap_new_generations_to_on`, `restore_key` | |
| Restore a Home's sealed key | `platform/home/src/relay_crypto/local_pairing.rs`: `seal_restore_key_with_ikm`, `open_restore_key` | `packages/protocol/src/relay-crypto/local-pairing.ts`: `sealRestoreKey`, `openRestoreKey` |

**Evidence.**

- Shared vectors in `packages/protocol/testdata/relay-crypto/recovery-keys.json`, built by `build-recovery-key-vectors.ts` and checked by both languages: the key's written and typed forms, both derivations and the first-Owner seal.
- Shared vectors in `packages/protocol/testdata/relay-crypto/vectors.json` (`restoreKey`), checked by both languages: a sealed Backup key and Recovery Key open under their own start and fail under another run's.
- `recovery_key.rs` unit tests: the two derivations differ, a wrap opens only under its own Recovery Key and context, and the first-Owner reply opens only for its Access Client.
- Core LAN tests (PostgreSQL): `local_link_handler_tests` covers the claim's reply and the recovery attempt limit; `backup_key_tests` covers Owner-only delivery, rotation when an Owner loses access, replacing the Recovery Key, the restore-key rule, and a check that Convex never receives the Backup key or anything derived from the Recovery Key.

**Open items for the review.**

- **An augmented PAKE.** Core keeps the Owner-recovery derivation, which is the CPace password itself. Someone with a copy of Core's database can therefore run a recovery from the Home network, for an Owner Account they can sign in as, without knowing the Recovery Key. ADR-0012 accepts this for now, since database access already gives them the Home, and rejected OPAQUE or SPAKE2+ because it needs a second PAKE implementation in both languages. We want the reviewer's view on whether that holds.
- **The zero nonce of the first-Owner seal.** It relies on the exported key being used for exactly one message per pair request.

## Addendum: retiring the Controller instance a restore replaced (NEM-147)

ADR-0013 says a restored Home is a new Controller instance. It keeps the Controller ID and identity key (ADR-0041, NEM-134), so neither tells the two instances apart. The identity epoch does. This affects items 3 and 8 of the scope.

**Raising the epoch.** When Core hands a backup to the Archiver, it passes the epoch of the Home it replaces and a random restore ID. The restored Core starts by setting its epoch past both that epoch and the backup's own, once per restore ID, before it loads its identity or serves a request. A restore that failed and brought the old Home back raises nothing. The restored Core talks to Convex only once the Archiver has kept the restore. If the health gate fails after the restored Core has published under the new epoch, the old Home would come back already retired, so Core holds Convex off until then.

**What Convex trusts.** The current epoch is the newest one the Controller has signed a Membership routing projection under. That is a signed fact (item 3), and only the restored instance, which holds the epoch, can sign under it. A Controller session states the epoch its instance runs at: `identityEpoch` in the session and registration bodies, carried as a claim in the session JWT, and 1 when absent. This statement is **not** signed. The session signature (`nemu-controller-session-v1`) and the registration signature are unchanged. A stated epoch never raises Convex's current epoch; Convex only compares it. A session or registration stating an epoch older than the current one is refused with `retired_epoch`, and so is every call made with a session minted for one: the Relay mailbox and replies, both projection outboxes, the Claim window, deregistering and Local link offers. Someone who can rewrite the body in transit can only state a lower epoch, which gets the session refused. That is no more than dropping the request.

**Access Clients.** Nothing changes for them (item 3). They take the new epoch from the republished, signed projection, or from the Controller's signed `retired_epoch` refusal, and keep their keys.

**The Owner's confirmation.** A restore of another Controller's backup, which includes every Restore a Home, is refused with `retirement_confirmation_required` unless the Owner confirms that Controller is retired. Core checks this against the archive header's Controller ID before it hands the backup to the Archiver.

**Code.**

| | Rust | TypeScript |
| --- | --- | --- |
| Raising the epoch | `platform/home/src/home_backups.rs`: `keep_after_restore_on`, `raise_identity_epoch_on`, `until_restore_commits` | |
| Stating it | `platform/relay/src/registration.rs`: `RegisterBody`, `SessionBody` | `packages/cloud/src/functions/controllers.ts`: `registerHttp`, `sessionHttp` |
| Refusing a retired instance | | `packages/cloud/src/lib/identityEpoch.ts`, `lib/auth.ts`: `requireControllerIdentity`, `lib/http.ts`: `withControllerSession` |

**Evidence.**

- Core LAN tests (PostgreSQL) in `home_backup_tests`: the epoch rises once, past both the backup and the Home it replaced. A failed restore keeps its epoch. Envelopes addressed to the old epoch get the signed refusal naming the new one, every projection is republished under it, Convex is held off until the restore is kept, and another Controller's backup needs the confirmation.
- `registration.rs` unit tests: registration and every session state the epoch.
- `controllerAuth.test.ts` and `relay.test.ts` (`convex-test`): a retired instance gets no session, and a session it already holds is refused at every Controller endpoint and in the mailbox.

## Addendum: signing Home backups and restoring them as untrusted input (NEM-144)

ADR-0049 has the full rules. It adds a signature to the Home backup archive and changes how the restore treats an archive's contents.

**Why.** An archive is encrypted to the Backup key's public half, which every header carries. Without a signature, anyone with a header can build an archive a Controller's own held key opens, and the restore runs its SQL as PostgreSQL's superuser and writes its files as root.

**The format.** `"NEMUHOME" || u32be(header length) || header JSON || ChaCha20-Poly1305 chunks || signature`. The header adds `identityKey`, the Controller's Ed25519 identity key, base64. The signature is 64 bytes of Ed25519 (`verify_strict`) by that key over `"nemu home backup signature v1" || SHA-256(every byte before the signature)`. The Archiver computes the digest as it writes and asks Core to sign it over the Archiver socket (`signArchive`), so the identity key never leaves Core. A restore reads the whole archive, authenticating each chunk and the signature, before it stops anything.

**Whose signature counts.** For a backup naming this Controller's ID, the header must name Core's own identity key. For another Controller's backup, the named key must derive the named Controller ID (ADR-0041). Both readers of the clear header, Rust and TypeScript, read the shared vectors in `packages/protocol/testdata/home-backup/header-vectors.json`.

**Restoring as untrusted input.** No link the archive makes is followed, setuid, setgid and sticky bits are dropped, entries belong to the store's owner, and the dump loads under `psql`'s `\restrict` with a random key, the dump's own `\restrict` lines removed.

**Residual risks we want reviewed.**

- The identity key is inside the encrypted payload. Anyone who can decrypt one backup of a Controller can sign a forged archive for it. A forged dump's SQL still runs as PostgreSQL's superuser, including `COPY ... PROGRAM`. The restore's file rules and `\restrict` limit only the parts outside SQL.
- `\restrict` needs `psql` 16.10 or later. The Archiver runs `psql` inside the Release's `postgres` container, whose `postgres:16-alpine` digest is pinned when the Release is published, so a Release pinned to an older 16.x would refuse the restore rather than load it unrestricted.
- The Backup key is now delivered over the Relay too, inside envelopes sealed end to end (NEM-63). Convex relays only ciphertext.
- A Cloud backup download grant redirects to a Convex storage URL that doesn't expire until the archive is deleted (ADR-0050).

**Code.**

| | Rust | TypeScript |
| --- | --- | --- |
| The format, the signature, the reader | `platform/backup-format/src/archive.rs`: `ArchiveWriter::finish`, `ArchiveReader::finish`, `header_in`, `signed_message` | `packages/controller/src/home-backups.ts`: `readBackupHeader` |
| Signing | `platform/home/src/archiver_control.rs`: `HomeBackupEvents::sign_archive` | |
| Whose signature counts | `platform/home/src/home_backups.rs`: `refuse_unknown_signer` | |
| Restoring as untrusted | `platform/archiver/src/stores.rs`: `write_entry`; `platform/archiver/src/database.rs`: `restricted` | |

**Evidence.**

- `nemu-backup-format` unit tests: an archive signed by another key, or altered anywhere, is refused, and the shared header vectors.
- Archiver tests (PostgreSQL): no write through a link in the archive, no `psql` command from the dump, no setuid bits.
- Core LAN tests (PostgreSQL) in `home_backup_tests`: a backup this Controller didn't sign is refused, and another Controller's must name the key its ID derives from.

