# Offer Cloud backups on Supporter Plans, with Owner-held keys

Status: proposed.

Amended by ADR-0055: the Supporter Plan is now called Nemu Cloud and the Whale Plan Nemu Cloud Plus. A Plan covers a limited number of the Homes an Account owns, and a Home can also qualify through its one 30-day Trial. The 30 days before deletion stay as they are.

Storing backups costs us money, so Cloud backup is a paid feature. A Home qualifies while at least one of its Owners has an Account on the Supporter or Whale Plan (Clerk subscription tiers). Members' Plans don't count. Any Owner can switch Cloud backup on or off for a Home, and switching it off deletes the Home's Cloud backups. Once on, the Controller takes a Cloud backup every night at a time Owners set (03:30 in the Home timezone by default). Convex keeps the latest 7 on the smaller Plan or a Trial and the latest 30 on the larger one, within the storage caps below. When the best Plan among the Owners drops, retention shrinks at the next successful backup. When no Owner qualifies any more, nightly backups stop and the existing Cloud backups stay restorable for 30 days before Convex deletes them. Deleting a Home deletes its Cloud backups at once, after offering to download the latest one. A Cloud backup over 4 GiB fails with a message telling the Owner to lower the History budget or save a local backup. History stays in Cloud backups.

The Backup key is held by the Controller, by every Owner Access Client, and in a wrap under the Recovery Key. The wrap uses the Recovery Key's Backup-key-wrap derivation, which is separate from the Owner-recovery derivation the Controller keeps (ADR-0012), so the Controller can unwrap it only when an Owner types the Recovery Key. That gives two rules for restoring. A Controller with its identity intact restores its own backups without asking for a key. New or wiped hardware needs the Backup key from an Owner's Access Client, or the Recovery Key when no Owner device is left. Restoring from the cloud onto new hardware starts from a signed-in Owner's Access Client on a Local link. Convex gives the new Controller a one-time grant to download the archive directly, and the Access Client passes the Backup key over the Local link. Convex never receives the key.

An Access Client receives the Backup key when it pairs as an Owner or when its Account becomes an Owner. When an Owner Membership ends or an Owner Access Client is revoked, the Controller generates a new Backup key, takes a Cloud backup with it straight away, and then deletes the Cloud backups under the old key. Local backup files already saved stay readable with the old key, and the dashboard says so. An Owner can replace the Recovery Key over a Local link. New backups then open only with the new key, and old files still open with the old one.

### How Core keeps and hands out the Backup key

Decided in NEM-461. Each generation is an X25519 key pair. Core keeps every generation it made, wrapped to the Recovery Key when the Home has one (ADR-0012). It makes generation 1 at the First-Owner claim, or at start for a Home claimed earlier, and the next one in the same transaction that ends an Owner Membership, demotes an Owner (an Owner-only role change, which can't demote the last Owner) or revokes an Owner's Access Client. Owner Access Clients fetch the current key with a request each time they connect to the Home, on a Local link or over the Relay, and again whenever the session reports a different role; they drop it when Core says they are no longer an Owner. Delivery is a request rather than a push in the pair reply, so pairing as an Owner and becoming one later work the same way. The Relay carries it because Relay envelopes are sealed end to end between the Access Client and Core (NEM-63): Convex sees only ciphertext, so the key still never reaches Convex, and an Owner promoted while away, or away since a rotation, gets the current generation without coming home. Replacing the Recovery Key and saving or restoring a backup stay Local-link-only.

### Storage caps

Decided in NEM-611. Each Plan caps the Cloud backup storage of one Home and of the Account that pays (ADR-0055). A Trial has no payer, so only the Home cap applies. Convex checks both in the transaction that records a backup, with the size from its own storage metadata.

- **Making room.** Retention applies first. If the new backup still doesn't fit, the uploading Home's oldest backups go. Its 2 latest stay, and the new backup counts as one of them, so the one before it is always kept. Counting the new one matters: otherwise a Home whose backups each take over a third of its cap could never replace its oldest two, and its backups would go stale. Another Home's backups are never deleted to make room.
- **Refusing.** A backup that still doesn't fit is refused with `storage_limit`. Its upload is deleted and every recorded backup stays. The Controller tells the Owner to save a local backup. It tries again the next night, not an hour later, because the same archive would be refused again.
- **Key rotation.** Backups under an older key don't get the protection of the 2 latest, because the rotation deletes them in its next step. The ones in the way go in the same transaction that records the new-key backup, so a rotation completes at the cap without passing it. If the new backup doesn't fit even without them, they stay, and the Controller tries again a day later or at the next nightly backup.
- **Homes already over a cap.** Nothing is deleted when the caps are switched on, or when a Plan gets smaller, until the next backup is recorded.
- **Local data.** The caps never delete or limit local data or local backups.

### What a Home backup carries of the key

Decided in NEM-146. Core's table of Backup key generations, private halves included, is part of the Home backup like every other table, so a restored Controller holds the generations it held before and still opens its older files without asking. This adds no exposure: the archive opens only with a Backup key, and anyone holding that key already has what the table would give away. The archive's clear header names the Controller, the generation and its public half, and carries that generation's Recovery Key wrap, so Core can apply the restoring rules above before it stops the Home. A restore onto an unclaimed Controller is Restore a Home: it runs in the Claim window instead of the First-Owner claim, over a Local link, with the Backup key or Recovery Key sealed to the Controller's signed pairing start.

### Hardening decided in the NEM-144 review

- **The backup a rotation owes survives failure.** The schedule keeps the generation the older Cloud backups were last deleted for. A newer current generation owes a Cloud backup, which Core takes before anything else, an hour after a failure, until Convex has deleted the Cloud backups under older generations. A restart doesn't lose it.
- **Uploads nobody recorded are deleted.** Convex storage holds only Cloud backup archives. The hourly sweep deletes any file older than six hours that no Cloud backup records: an upload whose record failed, or whose Core stopped before recording it.
- **Restoring another Controller's backup moves past its live epoch.** That backup's own epoch may be older than its Controller's last restore in place. Before the Archiver starts, Core asks Convex (`/backups/identity-epoch`) for the newest epoch that Controller signed a projection under, and the restored Home moves past it as well as past the backup's and its own. When Convex can't be reached, Core refuses the restore with `retired_epoch_unknown` instead of guessing. Any Controller session may ask about any Controller ID: an epoch only counts a Home's restores, and stating one retires nothing.
- **A replaced Controller stops backing up.** Once Convex refuses this Controller as one a restore retired, Core takes no more Cloud backups.
- **How long a download lasts.** A download grant is one-time, but redeeming it redirects to the storage URL Convex gives for the archive, and Convex doesn't expire those. The URL works until the archive is deleted by retention, switching Cloud backup off, or deleting the Home. Anyone who copies it can fetch the archive, which still opens only with a Backup key or the Recovery Key. Convex HTTP actions can't stream multi-GiB bodies, so the grant can't serve the archive itself; URLs that expire would need storage outside Convex.

## Considered options

- **A separate backup password.** Rejected. Owners would have one more secret to lose next to the Recovery Key.
- **Recovery Key only, no Owner-held key.** Rejected. Replacing hardware is the most common restore, and typing the Recovery Key every time would make it painful.
- **Cloud backup for every Plan.** Rejected because of storage cost.

## Consequences

- Convex can read four fields of each Cloud backup: creation time, size, Release and Backup key generation (amends ADR-0011).
- Convex learns which Members of a Home are Owners: the Membership routing projection carries the role, signed by the Controller, and a role change republishes it (amends ADR-0011).
- Restoring a Cloud backup needs a signed-in Owner Account of that Home to list and fetch it. The Recovery Key decrypts the archive but doesn't stand in for the Account.
