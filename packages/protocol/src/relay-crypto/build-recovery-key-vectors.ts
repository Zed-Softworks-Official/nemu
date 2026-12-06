// Builds the shared Recovery Key vectors from fixed bytes.
// `recovery-key.test.ts` checks that this output equals
// `testdata/relay-crypto/recovery-keys.json`, and regenerates the file when
// run with NEMU_WRITE_VECTORS=1. Core's `relay_crypto::recovery_key` tests
// derive and seal the same inputs and must produce the same bytes.

import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { hexEncode, utf8Encode } from './bytes.ts'
import {
    formatRecoveryKey,
    ownerRecoverySecret,
    sealFirstOwnerRecoveryKey,
} from './recovery-key.ts'

function seed(name: string, length = 32): Uint8Array {
    return sha256(utf8Encode(`nemu-recovery-key-vectors/${name}`)).slice(
        0,
        length
    )
}

export function buildRecoveryKeyVectors() {
    const key = seed('key', 20)
    const shown = formatRecoveryKey(key)
    const replyKey = seed('reply-key')
    const controllerId = 'nemu_00000000feedbeef'
    const accessClientId = '6f1c1d2e-8a39-4c55-9a43-0b1f2c3d4e5f' // gitleaks:allow (a fixed public test ID)
    return {
        key: hexEncode(key),
        shown,
        // As an Owner might type it back.
        typed: shown.toLowerCase().replaceAll('-', ' '),
        ownerRecoverySecret: hexEncode(ownerRecoverySecret(shown)),
        // Core's alone; built here only so both sides agree on it.
        backupWrapKey: hexEncode(
            hkdf(
                sha256,
                key,
                utf8Encode('nemu-recovery-key-v1'),
                utf8Encode('nemu-recovery-key-backup-wrap-v1'),
                32
            )
        ),
        firstOwner: {
            replyKey: hexEncode(replyKey),
            controllerId,
            accessClientId,
            sealed: hexEncode(
                sealFirstOwnerRecoveryKey({
                    replyKey,
                    controllerId,
                    accessClientId,
                    recoveryKey: shown,
                })
            ),
        },
    }
}
