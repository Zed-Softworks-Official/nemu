// Seam 3 (NEM-63 spec): `pairWithRecoveryKey` with Access Client keys,
// against a LAN Controller that runs CPace over plain HTTP. The Recovery Key
// is the only pairing secret left (ADR-0039).

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    ed25519PublicKey,
    hexDecode,
    verifyGrant,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { createMemoryAccessClientKeyStore } from './access-client-keys.ts'
import { FakeLanController } from './fake-lan-controller.ts'
import { pairWithRecoveryKey } from './pairing.ts'

const RECOVERY_KEY = 'test-recovery-key'
const TOKEN = 'user_owner'

let controller: FakeLanController | undefined

afterEach(() => {
    controller?.stop()
    controller = undefined
    templates.length = 0
})

async function home(
    options: ConstructorParameters<typeof FakeLanController>[0] = {}
) {
    controller = await new FakeLanController({
        recoveryKey: RECOVERY_KEY,
        ...options,
    }).start()
    return controller
}

const templates: string[] = []

const identity = {
    clientLabel: 'Kitchen phone',
    getToken: async ({ template }: { template: string }) => {
        templates.push(template)
        return TOKEN
    },
    recoveryKey: RECOVERY_KEY,
}

describe('pairWithRecoveryKey with Access Client keys', () => {
    it('pairs with CPace and keeps the keys, the grant and the pinned Controller keys', async () => {
        const lan = await home()
        const keyStore = createMemoryAccessClientKeyStore()

        const result = await pairWithRecoveryKey(lan.baseUrl, {
            ...identity,
            keyStore,
        })

        const record = await keyStore.load(lan.controllerId)
        assert.ok(record)
        assert.deepEqual(result.enrollment, record.enrollment)
        assert.deepEqual(record.enrollment.controllerSigningKey, lan.signingKey)
        assert.deepEqual(
            record.enrollment.controllerEncryptionKey,
            lan.encryptionKey
        )
        const grant = verifyGrant(
            record.enrollment.grant,
            lan.controllerId,
            lan.signingKey
        )
        assert.equal(grant.accessClientId, record.enrollment.accessClientId)
        assert.equal(grant.membershipId, record.enrollment.membershipId)
        assert.deepEqual(grant.signingKey, record.keys.signingKey)
        assert.deepEqual(grant.encryptionKey, record.keys.encryptionKey)

        // The key never goes over the wire, and nothing asks for a bearer token.
        assert.equal(JSON.stringify(lan.requests).includes(RECOVERY_KEY), false)
        assert.deepEqual(
            lan.requests.map(
                (r) =>
                    `${r.method} ${r.path.replace(/runs\/[^/]+/, 'runs/:id')}`
            ),
            [
                'GET /api/identify',
                'POST /api/pairing/runs',
                'POST /api/pairing/runs/:id/exchange',
                'POST /api/pairing/runs/:id/confirm',
            ]
        )
        // A CPace run names its secret: a bare start is a signed run.
        assert.deepEqual(lan.requests[1]?.body, { secret: 'recoveryKey' })
        // The Account comes from the `nemu-pairing` token alone.
        assert.deepEqual(templates, ['nemu-pairing'])
        assert.deepEqual(Object.keys(lan.requests[2]?.body ?? {}).sort(), [
            'adA',
            'clientLabel',
            'pairingToken',
            'ya',
        ])
        assert.equal(lan.requests[2]?.body?.pairingToken, TOKEN)
    })

    it('refuses to pair when signed out, and sends no exchange', async () => {
        const lan = await home()
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan.baseUrl, {
                ...identity,
                getToken: async () => null,
                keyStore,
            }),
            { code: 'signed_out' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
        assert.ok(!lan.requests.some((r) => r.path.endsWith('/exchange')))
    })

    it('refuses to pair when signed out, and sends no exchange', async () => {
        const lan = await home()
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan.baseUrl, {
                ...identity,
                getToken: async () => null,
                keyStore,
            }),
            { code: 'signed_out' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
        assert.ok(!lan.requests.some((r) => r.path.endsWith('/exchange')))
    })

    it('refuses a Controller that does not know the key, and keeps nothing', async () => {
        const lan = await home({ recoveryKey: 'another-recovery-key' })
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan.baseUrl, {
                ...identity,
                keyStore,
            }),
            { code: 'invalid_recovery_key' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
        // It never sends its confirmation tag to a Controller it could not verify.
        assert.equal(
            lan.requests.some((r) => r.path.endsWith('/confirm')),
            false
        )
    })

    it('refuses a grant not signed by the key it pinned', async () => {
        const lan = await home({
            advertisedKeys: {
                signingKey: ed25519PublicKey(
                    crypto.getRandomValues(new Uint8Array(32))
                ),
                encryptionKey: x25519PublicKey(
                    crypto.getRandomValues(new Uint8Array(32))
                ),
            },
        })
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan.baseUrl, {
                ...identity,
                keyStore,
            }),
            { code: 'invalid_grant' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
    })

    // Rust's `verify_strict` and the clients must never disagree about a
    // key, so a small-order or torsion key is refused before it is pinned.
    const signingKey = ed25519PublicKey(new Uint8Array(32).fill(3))
    const encryptionKey = x25519PublicKey(new Uint8Array(32).fill(4))
    const weakKeys: Array<
        [string, { signingKey: Uint8Array; encryptionKey: Uint8Array }]
    > = [
        [
            'a small-order signing key',
            { signingKey: hexDecode(`01${'00'.repeat(31)}`), encryptionKey },
        ],
        [
            'a signing key of order 8',
            {
                signingKey: hexDecode(
                    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'
                ),
                encryptionKey,
            },
        ],
        [
            'a small-order encryption key',
            { signingKey, encryptionKey: new Uint8Array(32) },
        ],
    ]
    for (const [name, weak] of weakKeys) {
        it(`refuses a Controller that pairs with ${name}`, async () => {
            const lan = await home({ advertisedKeys: weak })
            const keyStore = createMemoryAccessClientKeyStore()
            await assert.rejects(
                pairWithRecoveryKey(lan.baseUrl, {
                    ...identity,
                    keyStore,
                }),
                { code: 'invalid_recovery_key' }
            )
            assert.equal(await keyStore.load(lan.controllerId), null)
            assert.ok(
                !lan.requests.some((r) => r.path.endsWith('/confirm')),
                'never confirms the exchange'
            )
        })
    }

    it('refuses a Controller of another Home before pairing', async () => {
        const lan = await home()
        await assert.rejects(
            pairWithRecoveryKey(lan.baseUrl, {
                ...identity,
                keyStore: createMemoryAccessClientKeyStore(),
                expectedControllerId: 'nemu_another_home',
            }),
            { code: 'wrong_home' }
        )
        assert.deepEqual(
            lan.requests.map((r) => r.path),
            ['/api/identify']
        )
    })
})
