# Provide local Owner recovery

Amended by ADR-0054: on nemuOS, a file on a USB stick is the final local recovery command.

Nemu creates an offline Recovery Key during first-Owner setup. The key and Home-network access can authorize a new Owner Access Client when every existing Access Client is lost. Operating-system access to the Controller provides a final local recovery command. Convex cannot bypass either recovery check.

Amended on 2026-12-30 for unclaimed Controllers (NEM-585). A Controller with no Members opens a fresh 30-minute Claim window once after each Controller restart. Restarting the box proves presence, as operating-system access does above, so an Owner who missed the first window needs no terminal. Core tells a Controller restart from its own by the kernel's boot ID, so a Core that crashes in a loop can't hold the window open. It measures the 30 minutes on the time since the Controller started, so a clock that network time corrects neither shortens nor extends them (NEM-597). The wall clock decides only when the host's uptime can't be read. If Core can't read the boot ID, a restart doesn't reopen a window that has expired, and the host command is the way back. A Controller that has never registered has no window to reopen: its first registration opens one. A claimed Controller never opens a window this way.

## How the Controller checks the Recovery Key

Decided in NEM-145. The Recovery Key is 160 random bits, written as 32 Crockford base32 characters in groups of four. The Controller makes it inside the First-Owner claim's transaction and sends it once, in the claim's pair reply, encrypted under a key exported from that pair request's HPKE context, because a Local link's handshakes aren't sealed. A claim after an OS-level reset makes a new one.

Two keys come from it by HKDF-SHA256, with different labels, so neither reveals the other or the Recovery Key:

- **Owner recovery** (`nemu-recovery-key-owner-recovery-v1`) is the CPace password of Recovery Key recovery. The Controller keeps this derivation, and nothing else, to check the Recovery Key. The Access Client derives it from the typed key, so the Recovery Key never crosses the wire.
- **Backup-key wrap** (`nemu-recovery-key-backup-wrap-v1`) seeds an X25519 key pair that the Home's Backup key is wrapped to with HPKE (ADR-0050). The Controller keeps only its public half, so it can wrap each new Backup key generation (NEM-461). It derives the private half only from a Recovery Key an Owner types.

So nothing the Controller keeps unlocks a backup.

An Owner on a Local link can replace the Recovery Key (NEM-461). That makes a new one, shown once, replaces both kept values and rewraps the current Backup key generation. It is also how a Home claimed before NEM-145 gets its first Recovery Key, and how an Owner whose claim reply was lost gets one: they pair again as the Owner and replace it. A retry of the same request is told the key was already sent; Core never stores the reply. The Owner-recovery derivation still stands in for the Recovery Key in a recovery run: someone with a copy of the Controller's database could run recovery, but only for an Owner Account they can sign in as, from the Home network. That is no more than they could already do with the host.

### Considered options

- **Keep the Recovery Key as plaintext, as recovery did before NEM-145.** Rejected: anyone who read the database could unwrap every backup.
- **An augmented PAKE (OPAQUE, SPAKE2+), so the stored verifier can't run a recovery.** Rejected for now. It needs a second PAKE implementation in Rust and TypeScript, and the stored value only authorizes what database access already allows. Revisit with the external crypto review.
- **A slow password hash (Argon2) over the Recovery Key.** Not needed. The key is 160 random bits, not a password, so it can't be guessed offline.

## Local recovery on nemuOS

Amended on 2026-12-30 by ADR-0054. nemuOS has no terminal for an Owner to use, so the final local recovery command is a file named `nemu-setup.json` on a USB stick. A unit in the image reads it at every start and needs nothing from a Release, so it works when the Home doesn't. Holding the stick at the Controller is the authority, as operating-system access is above, and Convex can't bypass it.

An OS-level reset on nemuOS means a Factory reset asked for by that file. It erases Home data and leaves an unclaimed Controller with a new Controller identity. Each request has an ID that the Owner makes up, and a Controller resets once for it, so a stick that stays in never resets a Controller twice. The First-Owner claim that follows makes a new Recovery Key, and Restore a Home brings the old Home back from a Home backup.
