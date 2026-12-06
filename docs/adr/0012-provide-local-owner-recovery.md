# Provide local Owner recovery

Nemu creates an offline Recovery Key during first-Owner setup. The key and Home-network access can authorize a new Owner Access Client when every existing Access Client is lost. Operating-system access to the Controller provides a final local recovery command. Convex cannot bypass either recovery check.

## How the Controller checks the Recovery Key

Decided in NEM-145. The Recovery Key is 160 random bits, written as 32 Crockford base32 characters in groups of four. The Controller makes it inside the First-Owner claim's transaction and sends it once, in the claim's pair reply, encrypted under a key exported from that pair request's HPKE context, because a Local link's handshakes aren't sealed. A claim after an OS-level reset makes a new one.

Two keys come from it by HKDF-SHA256, with different labels, so neither reveals the other or the Recovery Key:

- **Owner recovery** (`nemu-recovery-key-owner-recovery-v1`) is the CPace password of Recovery Key recovery. The Controller keeps this derivation, and nothing else, to check the Recovery Key. The Access Client derives it from the typed key, so the Recovery Key never crosses the wire.
- **Backup-key wrap** (`nemu-recovery-key-backup-wrap-v1`) wraps the Home's Backup key (ADR-0050). The Controller never keeps it. It derives it only from a Recovery Key an Owner types.

So nothing the Controller keeps unlocks a backup. The Owner-recovery derivation still stands in for the Recovery Key in a recovery run: someone with a copy of the Controller's database could run recovery, but only for an Owner Account they can sign in as, from the Home network. That is no more than they could already do with the host.

### Considered options

- **Keep the Recovery Key as plaintext, as recovery did before NEM-145.** Rejected: anyone who read the database could unwrap every backup.
- **An augmented PAKE (OPAQUE, SPAKE2+), so the stored verifier can't run a recovery.** Rejected for now. It needs a second PAKE implementation in Rust and TypeScript, and the stored value only authorizes what database access already allows. Revisit with the external crypto review.
- **A slow password hash (Argon2) over the Recovery Key.** Not needed. The key is 160 random bits, not a password, so it can't be guessed offline.
