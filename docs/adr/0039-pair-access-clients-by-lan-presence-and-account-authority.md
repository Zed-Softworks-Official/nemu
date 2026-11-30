# Pair Access Clients by LAN presence and Account authority

Status: accepted and implemented (NEM-159); Owners pair without approval since NEM-193. Supersedes ADR-0037 for Local pairing; ADR-0037's CPace exchange remains for Recovery Key recovery.

Local pairing needs no typed code. An Access Client pairs when a signed-in Account reaches the Controller over the Home network and holds one source of authority. The first is a **First-Owner claim** on an unclaimed Controller during its Claim window. The second is an **Invitation** for that Account. The third is an **Owner's Account**: an active Owner pairs a new Access Client on their own authority (NEM-193). The fourth, for every other Member, is an **Access Client approval** from another Access Client of the same Membership, or from an Owner. LAN presence alone never grants access. It is the Presence check, and the authority comes from the Account. We dropped the 6-digit code because typing it made setup clumsy, and the Account and Invitation model already says who may join.

The code also proved that the client had reached the real Controller. That proof now comes from the Controller's identity key. The Controller signs the pairing handshake, and the client checks that signature against the Controller public identity in Convex. For an Owner, an Invitation or an approval, that is the key in the signed Membership routing projection. For a First-Owner claim, it is the Controller's registration (NEM-134), and an unregistered Controller refuses claims with "finish install first". Convex can name a key but cannot use one: it holds no private keys and cannot grant access. Impersonating a Controller would therefore need both a compromised Convex and access to the LAN. When several Controllers share a LAN, the client picks the Controller by identity key and never by whichever one answered first (ADR-0008).

## Decisions

- **Claim window.** It opens on first boot after install and after an OS-level reset, and closes at the first claim or after 30 minutes. A host command reopens it. The first signed-in Account on the LAN to claim becomes the Owner without confirmation on the host. The installer prints which Account claimed the Home, and an OS-level reset (ADR-0012) undoes a wrong claim.
- **Access Client approval.** Any Access Client of the same Membership can approve over LAN or Relay, and so can any Owner. The new Access Client must be on the LAN, and an approval request expires after 5 minutes. When a Member has lost every Access Client, an Owner approves.
- **Owners** need no approval (NEM-193). An Owner who opens Nemu in a new browser, or whose browser lost its stored keys, has nothing to approve from: the old Access Client stays on the Controller until it is revoked, so "approve from another Access Client" often has no device behind it. The Owner's Account is the authority, as it is for the First-Owner claim.
- **Invitations** need no approval, because the Invitation is the Owner's approval. Accepting one still needs LAN access (ADR-0020).
- **Bluetooth** is out of scope for beta. Pairing runs over the Home network only, and Bluetooth setup is tracked as a follow-up.

## Considered options

- **Keep the Pairing code under CPace (ADR-0037).** Rejected because it adds friction to every pairing, and the Invitation and Account model already provides the authorization.
- **Confirm First-Owner claims on the host.** Rejected because it adds friction for every install to stop a short-window race that a reset already fixes.
- **Treat any signed-in Account on the LAN as authorized.** Rejected because guests, housemates and compromised devices share home networks.
- **Require an approval for an Owner's new Access Client.** Rejected in NEM-193, after shipping in NEM-166. Owners got stuck on "Waiting for approval" with no device to approve from, and the Recovery Key was the only way out. Skipping approval only for an Owner with no Access Client was also rejected, because lost browser keys leave a stale Access Client behind. The cost: a stolen Owner session plus LAN access is enough to pair. Every Owner pairing is in the Audit log as `access_client_paired` with method `owner`.
