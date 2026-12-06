// Seam 3 (NEM-63 spec): pairing with the Recovery Key and Access Client
// keys, as CPace handshakes on a Local link. The Recovery Key is the only
// pairing secret left (ADR-0039).

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    ed25519PublicKey,
    hexDecode,
    verifyGrant,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { createMemoryAccessClientKeyStore } from './access-client-keys.ts'
import { FakePairingController } from './fake-pairing-controller.ts'
import { recoverOverLocalLink } from './local-link-pairing.ts'
import type { PairWithRecoveryKeyInput } from './pairing.ts'
import { FakeLinkController } from './transports/fake-local-link.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'

const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)
const TOKEN = 'user_owner'

const links: LocalLink[] = []

afterEach(() => {
    for (const link of links.splice(0)) link.close()
    templates.length = 0
})

async function home(
    options: ConstructorParameters<typeof FakePairingController>[0] = {}
) {
    return new FakePairingController({
        recoveryKey: RECOVERY_KEY,
        ...options,
    })
}

/** Pairs with the Recovery Key over a new Local link to `lan`. */
function pairWithRecoveryKey(
    lan: FakePairingController,
    input: Omit<PairWithRecoveryKeyInput, 'controllerId'> & {
        controllerId?: string
    }
) {
    const core = new FakeLinkController({ pairing: lan })
    const link = new LocalLink(dataChannelPipe(core.connect()))
    links.push(link)
    return recoverOverLocalLink(link, {
        controllerId: lan.controllerId,
        ...input,
    })
}

/** The handshake types `lan` was sent, in order. */
const sent = (lan: FakePairingController) =>
    lan.handshakes.map((message) => message.type)

const templates: string[] = []

const identity = {
    clientLabel: 'Kitchen phone',
    getToken: async ({ template }: { template: string }) => {
        templates.push(template)
        return TOKEN
    },
    recoveryKey: RECOVERY_KEY,
}

describe('Recovery Key pairing on a Local link', () => {
    it('pairs with CPace and keeps the keys, the grant and the pinned Controller keys', async () => {
        const lan = await home()
        const keyStore = createMemoryAccessClientKeyStore()

        const enrollment = await pairWithRecoveryKey(lan, {
            ...identity,
            keyStore,
        })

        const record = await keyStore.load(lan.controllerId)
        assert.ok(record)
        assert.deepEqual(enrollment, record.enrollment)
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
        assert.equal(
            JSON.stringify(lan.handshakes).includes(RECOVERY_KEY),
            false
        )
        assert.deepEqual(sent(lan), [
            'startPairing',
            'exchangePairingKeys',
            'confirmPairing',
        ])
        // A CPace run names its secret: a bare start is a signed run.
        assert.deepEqual(lan.handshakes[0], {
            type: 'startPairing',
            secret: 'recoveryKey',
        })
        // The Account comes from the `nemu-pairing` token alone.
        assert.deepEqual(templates, ['nemu-pairing'])
        const exchange = lan.handshakes[1]
        assert.equal(exchange?.type, 'exchangePairingKeys')
        const {
            type: _,
            runId: __,
            ...body
        } = exchange?.type === 'exchangePairingKeys' ? exchange : ({} as never)
        assert.deepEqual(Object.keys(body).sort(), [
            'adA',
            'clientLabel',
            'sealedToken',
            'ya',
        ])
        // Sealed to the Controller: a listener on the link never reads it.
        assert.equal(JSON.stringify(lan.handshakes).includes(TOKEN), false)
        assert.deepEqual(lan.pairingTokens, [TOKEN])
    })

    it('refuses to pair when signed out, and sends no exchange', async () => {
        const lan = await home()
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan, {
                ...identity,
                getToken: async () => null,
                keyStore,
            }),
            { code: 'signed_out' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
        assert.ok(!sent(lan).includes('exchangePairingKeys'))
    })

    it('refuses what is not a Recovery Key before it starts a run', async () => {
        const lan = await home()
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan, {
                ...identity,
                recoveryKey: 'not a recovery key',
                keyStore,
            }),
            { code: 'invalid_recovery_key' }
        )
        // No run, so no guess spent.
        assert.deepEqual(sent(lan), [])
    })

    it('refuses a Controller that does not know the key, and keeps nothing', async () => {
        const lan = await home({
            recoveryKey: '0000-0000-0000-0000-0000-0000-0000-0000',
        })
        const keyStore = createMemoryAccessClientKeyStore()

        await assert.rejects(
            pairWithRecoveryKey(lan, {
                ...identity,
                keyStore,
            }),
            { code: 'invalid_recovery_key' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
        // It never sends its confirmation tag to a Controller it could not verify.
        assert.equal(sent(lan).includes('confirmPairing'), false)
    })

    it('refuses a Controller whose CPace keys are not the ones it signed', async () => {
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
            pairWithRecoveryKey(lan, {
                ...identity,
                keyStore,
            }),
            { code: 'invalid_recovery_key' }
        )
        assert.equal(await keyStore.load(lan.controllerId), null)
        assert.equal(sent(lan).includes('confirmPairing'), false)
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
                pairWithRecoveryKey(lan, {
                    ...identity,
                    keyStore,
                }),
                { code: 'invalid_recovery_key' }
            )
            assert.equal(await keyStore.load(lan.controllerId), null)
            assert.ok(
                !sent(lan).includes('confirmPairing'),
                'never confirms the exchange'
            )
        })
    }

    it('refuses a Controller of another Home before pairing', async () => {
        const lan = await home()
        await assert.rejects(
            pairWithRecoveryKey(lan, {
                ...identity,
                keyStore: createMemoryAccessClientKeyStore(),
                controllerId: 'nemu_another_home',
            }),
            { code: 'wrong_home' }
        )
        assert.deepEqual(sent(lan), ['startPairing'])
    })
})
