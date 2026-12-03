# Pair the Canary dashboard by Channel handoff

Status: accepted.

This amends ADR-0039: a new Access Client no longer always has to be on the Home network to pair.

`canary.nemu.sh` and `app.nemu.sh` are different origins. A browser's Access Client keys are non-extractable Web Crypto keys in its origin's IndexedDB (ADR-0001), so the Canary dashboard always starts as a new, unpaired Access Client. Under ADR-0039 it could pair only on the Home network. An Owner who switched a Home to Canary while away would be redirected to a dashboard that cannot connect.

We allow a **Channel handoff**: a paired Access Client on one dashboard approves a new Access Client for the **same Membership** on the other channel's dashboard. This works over a Local link or Relay. The Canary dashboard generates its own keys. The paired dashboard, which already holds the same access, signs the approval and sends it to the Controller. The Controller records it in the Audit log as `access_client_paired` with method `channel_handoff`. The handoff runs automatically during the channel redirect. When someone opens `canary.nemu.sh` directly without an Access Client for the Home, the Canary dashboard runs the handoff by going through `app.nemu.sh` and back. If that browser has no paired Access Client either, the user pairs on the Home network as before. `app.nemu.sh?stay=1` suppresses the redirect for one visit, so a failed handoff never locks anyone out.

The Canary dashboard's Access Client stays paired when the Home returns to Stable. It is labeled "Canary dashboard" in the Access Client list and is revoked like any other.

## Considered options

- **Pair the Canary dashboard on the Home network like any new browser.** Rejected: remote Owners and Members are locked out after the redirect.
- **Move the existing key to the other origin.** Rejected: the keys are non-extractable by design, and making them extractable would weaken every browser.
- **Allow any paired Access Client to approve any new Access Client over Relay.** Rejected as broader than needed. The handoff covers only the other channel's dashboard for the approver's own Membership.
- **Revoke the Canary dashboard's Access Client when the Home returns to Stable.** Rejected: it would force another handoff on the next switch, and Owners can revoke it by hand.

## Consequences

- The new dashboard collects its grant from the approver's navigation, not from Core, so Core signs its encryption key into the handoff reply (`nemu-controller-encryption-key-v1`) and the new dashboard verifies it against the Controller ID before saving. See the crypto review packet's Channel handoff addendum.
- Core cannot verify which dashboard origin a request comes from, so the dashboards enforce the "other channel's dashboard" rule. Core enforces only an active approver, the approver's own Account and Membership, and the `dashboard` value as a label for the Access Client list.
- The `nemu-pairing` token binds neither the Controller nor the offered keys, so anyone holding the Account's Clerk session could build an offer and send its approve link. The approving dashboard therefore approves at once only a handoff its own tab started (a one-time `sessionStorage` marker for that Home, written before it navigates to the other dashboard); any other offer, including a direct visit to `canary.nemu.sh`, asks "Pair <other dashboard> with <Home>?" first.
