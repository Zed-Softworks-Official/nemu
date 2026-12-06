// The Recovery Key (ADR-0012, ADR-0050), the Access Client's side. Twin of
// Core's `relay_crypto::recovery_key`; see that module for the design.
//
// The Access Client never keeps the Recovery Key. It reads one from the
// First-Owner claim's pair reply to show it once, and turns one the Owner
// types into its Owner-recovery derivation, the CPace password of Recovery
// Key recovery. The Backup-wrap derivation is Core's alone.

import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { lvCat, utf8Encode } from './bytes.ts'
import { aeadOpen, aeadSeal, NONCE_LENGTH } from './hpke.ts'

/** The Recovery Key's length in bytes. */
export const RECOVERY_KEY_LENGTH = 20
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CHARS = (RECOVERY_KEY_LENGTH * 8) / 5
const GROUP = 4

const SALT = utf8Encode('nemu-recovery-key-v1')
export const OWNER_RECOVERY_INFO = utf8Encode(
    'nemu-recovery-key-owner-recovery-v1'
)
/** HPKE exporter context of the First-Owner claim's reply key. */
export const FIRST_OWNER_EXPORT = utf8Encode('nemu-first-owner-recovery-key-v1')
const FIRST_OWNER_LABEL = utf8Encode('nemu-first-owner-recovery-key-payload-v1')

export class RecoveryKeyError extends Error {
    constructor() {
        super('invalid_recovery_key')
        this.name = 'RecoveryKeyError'
    }
}

/**
 * Reads a Recovery Key as an Owner types it: any case, with or without
 * hyphens and spaces, and `O`, `I` and `L` read as `0`, `1` and `1`.
 * Throws `RecoveryKeyError`.
 */
export function parseRecoveryKey(text: string): Uint8Array {
    const out = new Uint8Array(RECOVERY_KEY_LENGTH)
    let bits = 0
    let held = 0
    let written = 0
    let read = 0
    for (const char of text) {
        if (char === '-' || /\s/.test(char)) continue
        const upper = char.toUpperCase()
        const value =
            upper === 'O'
                ? 0
                : upper === 'I' || upper === 'L'
                  ? 1
                  : ALPHABET.indexOf(upper)
        if (value < 0 || upper.length !== 1) throw new RecoveryKeyError()
        read += 1
        if (read > CHARS) throw new RecoveryKeyError()
        bits = ((bits << 5) | value) & 0xffff
        held += 5
        if (held >= 8) {
            held -= 8
            out[written] = (bits >> held) & 0xff
            written += 1
            bits &= (1 << held) - 1
        }
    }
    if (read !== CHARS) throw new RecoveryKeyError()
    return out
}

/** `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`, as the Owner writes it down. */
export function formatRecoveryKey(key: Uint8Array): string {
    if (key.length !== RECOVERY_KEY_LENGTH) throw new RecoveryKeyError()
    let chars = ''
    let bits = 0
    let held = 0
    for (const byte of key) {
        bits = ((bits << 8) | byte) & 0xffff
        held += 8
        while (held >= 5) {
            held -= 5
            chars += ALPHABET[(bits >> held) & 31]
        }
        bits &= (1 << held) - 1
    }
    const groups: string[] = []
    for (let i = 0; i < chars.length; i += GROUP) {
        groups.push(chars.slice(i, i + GROUP))
    }
    return groups.join('-')
}

/**
 * The Owner-recovery derivation of a typed Recovery Key: the CPace password
 * of Recovery Key recovery. Throws `RecoveryKeyError`.
 */
export function ownerRecoverySecret(typed: string): Uint8Array {
    return hkdf(sha256, parseRecoveryKey(typed), SALT, OWNER_RECOVERY_INFO, 32)
}

type FirstOwnerReply = {
    replyKey: Uint8Array
    controllerId: string
    accessClientId: string
}

function firstOwnerAad(reply: FirstOwnerReply): Uint8Array {
    return lvCat(
        FIRST_OWNER_LABEL,
        utf8Encode(reply.controllerId),
        utf8Encode(reply.accessClientId)
    )
}

/**
 * Core's side of `openFirstOwnerRecoveryKey`, for fakes and the wire
 * vectors: the Recovery Key `typed` sealed under the reply key.
 */
export function sealFirstOwnerRecoveryKey(
    input: FirstOwnerReply & { recoveryKey: string }
): Uint8Array {
    return aeadSeal(
        input.replyKey,
        new Uint8Array(NONCE_LENGTH),
        firstOwnerAad(input),
        parseRecoveryKey(input.recoveryKey)
    )
}

/**
 * Opens the Recovery Key a First-Owner claim's pair reply carries, under
 * the reply key exported from that pair request, and formats it to show.
 * Throws `HpkeError` when it doesn't open.
 */
export function openFirstOwnerRecoveryKey(
    input: FirstOwnerReply & { sealed: Uint8Array }
): string {
    const key = aeadOpen(
        input.replyKey,
        new Uint8Array(NONCE_LENGTH),
        firstOwnerAad(input),
        input.sealed
    )
    return formatRecoveryKey(key)
}
