// The Recovery Key against the shared vectors. Core's
// `relay_crypto::recovery_key` derives and seals the same inputs. To
// regenerate the fixture after a deliberate format change, run
// `NEMU_WRITE_VECTORS=1 pnpm test`, then `pnpm exec biome format --write
// testdata`, then Core's `cargo test recovery_key`.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { buildRecoveryKeyVectors } from './build-recovery-key-vectors.ts'
import { hexDecode, hexEncode } from './bytes.ts'
import { HpkeError } from './hpke.ts'
import {
    formatRecoveryKey,
    openFirstOwnerRecoveryKey,
    ownerRecoverySecret,
    parseRecoveryKey,
    RecoveryKeyError,
} from './recovery-key.ts'

const FIXTURE_URL = new URL(
    '../../../testdata/relay-crypto/recovery-keys.json',
    import.meta.url
)

type Vectors = ReturnType<typeof buildRecoveryKeyVectors>

const built = buildRecoveryKeyVectors()
if (process.env.NEMU_WRITE_VECTORS === '1') {
    writeFileSync(FIXTURE_URL, `${JSON.stringify(built, null, 4)}\n`)
}
const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as Vectors

describe('the Recovery Key', () => {
    it('matches the checked-in vectors', () => {
        assert.deepEqual(built, fixture)
    })

    it('is written in eight groups of four Crockford base32 characters', () => {
        // RFC 4648 base32 of bytes 0..19 is AAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQT;
        // in Crockford's alphabet that reads as below.
        const bytes = Uint8Array.from({ length: 20 }, (_, i) => i)
        assert.equal(
            formatRecoveryKey(bytes),
            '000G-40R4-0M30-E209-185G-R38E-1W81-24GK'
        )
        assert.deepEqual(
            parseRecoveryKey('ooog 40r4 om30 e2o9 l85g r38e iw81 24gk'),
            bytes
        )
    })

    it('reads back however the Owner types it', () => {
        assert.equal(hexEncode(parseRecoveryKey(fixture.typed)), fixture.key)
        assert.equal(
            hexEncode(ownerRecoverySecret(fixture.typed)),
            fixture.ownerRecoverySecret
        )
    })

    it('refuses what is not a Recovery Key', () => {
        for (const bad of [
            '',
            fixture.shown.slice(0, -1),
            `${fixture.shown}0`,
            fixture.shown.replace(/[A-Z]/, 'U'),
        ]) {
            assert.throws(() => parseRecoveryKey(bad), RecoveryKeyError, bad)
        }
    })

    it('opens from the First-Owner claim only for its Access Client', () => {
        const v = fixture.firstOwner
        const input = {
            replyKey: hexDecode(v.replyKey),
            controllerId: v.controllerId,
            accessClientId: v.accessClientId,
            sealed: hexDecode(v.sealed),
        }
        assert.equal(openFirstOwnerRecoveryKey(input), fixture.shown)
        assert.throws(
            () =>
                openFirstOwnerRecoveryKey({
                    ...input,
                    accessClientId: 'another',
                }),
            HpkeError
        )
    })
})
