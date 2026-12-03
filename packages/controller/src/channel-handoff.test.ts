import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    b64urlEncode,
    deriveControllerId,
    ed25519PublicKey,
    ed25519Signer,
    issueGrant,
    signControllerEncryptionKey,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import {
    accessClientKeysFromSecrets,
    createMemoryAccessClientKeyStore,
} from './access-client-keys.ts'
import {
    type ChannelHandoffGrant,
    collectChannelHandoff,
    createChannelHandoffOffer,
} from './channel-handoff.ts'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const HOME_A = `nemu_${'a'.repeat(32)}`

const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

const canaryKeys = accessClientKeysFromSecrets(
    new Uint8Array(32).fill(41),
    new Uint8Array(32).fill(42)
)

const signedIn = async () => 'pairing-token'

describe('Creating a Channel handoff offer', () => {
    it('names the dashboard, the new public keys and the Account proof', async () => {
        const asked: string[] = []
        const offer = await createChannelHandoffOffer({
            dashboard: 'canary',
            keys: canaryKeys,
            getToken: async ({ template }) => {
                asked.push(template)
                return 'pairing-token'
            },
        })
        assert.deepEqual(asked, ['nemu-pairing'])
        assert.deepEqual(offer, {
            dashboard: 'canary',
            pairingToken: 'pairing-token',
            signingKey: b64urlEncode(canaryKeys.signingKey),
            encryptionKey: b64urlEncode(canaryKeys.encryptionKey),
        })
    })

    it('refuses when signed out', async () => {
        await assert.rejects(
            createChannelHandoffOffer({
                dashboard: 'canary',
                keys: canaryKeys,
                getToken: async () => null,
            }),
            { code: 'signed_out' }
        )
    })
})

describe('Approving a Channel handoff', () => {
    function approver(mode: 'lan' | 'relay') {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: mode === 'lan',
            acceptedAccessClients: ['stable-browser'],
        })
        const connection = new ControllerConnection({
            reprobeIntervalMs: 60_000,
            controllerId: home.controllerId,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME_A]: 'stable-browser',
            }),
            connectors: fakeControllerConnectors(home),
        })
        connections.push(connection)
        return { home, connection }
    }

    for (const mode of ['lan', 'relay'] as const) {
        it(`pairs the other dashboard over ${mode} and returns the Controller's reply with the pinned signing key`, async () => {
            const { home, connection } = approver(mode)
            await connection.start()
            assert.equal(connection.getStatus().mode, mode)
            const offer = await createChannelHandoffOffer({
                dashboard: 'canary',
                keys: canaryKeys,
                getToken: signedIn,
            })

            const grant = await connection.approveChannelHandoff(offer)

            assert.equal(grant.controllerId, HOME_A)
            assert.equal(home.accepts(grant.accessClientId), true)
            // The approver's pinned key, from `fakeAccessClientKeyStore`.
            assert.equal(
                grant.controllerSigningKey,
                b64urlEncode(new Uint8Array(32).fill(1))
            )
            // The fake Controller's placeholder signed encryption key.
            assert.equal(
                grant.controllerEncryptionKey,
                b64urlEncode(new Uint8Array(32).fill(2))
            )
            assert.equal(
                grant.controllerEncryptionKeySignature,
                'fake-signature'
            )
            assert.deepEqual(home.channelHandoffs, [
                { offer, accessClientId: grant.accessClientId, via: mode },
            ])
            assert.deepEqual(
                home.accessClients.map((client) => client.label),
                ['Canary dashboard']
            )
        })
    }

    it('surfaces the Controller’s refusal code', async () => {
        const { home, connection } = approver('relay')
        home.channelHandoffRefusal = 'channel_handoff_other_account'
        await connection.start()
        const offer = await createChannelHandoffOffer({
            dashboard: 'stable',
            keys: canaryKeys,
            getToken: signedIn,
        })
        await assert.rejects(connection.approveChannelHandoff(offer), {
            code: 'channel_handoff_other_account',
        })
        assert.deepEqual(home.channelHandoffs, [])
    })
})

describe('Collecting a Channel handoff', () => {
    const controllerSecret = new Uint8Array(32).fill(7)
    const controllerSigningKey = ed25519PublicKey(controllerSecret)
    const controllerEncryptionKey = x25519PublicKey(new Uint8Array(32).fill(8))
    const controllerId = deriveControllerId(controllerSigningKey)

    async function handedOff(
        keys: { signingKey: Uint8Array; encryptionKey: Uint8Array },
        overrides: Partial<ChannelHandoffGrant> = {}
    ): Promise<ChannelHandoffGrant> {
        const grant = await issueGrant(
            {
                controllerId,
                accessClientId: 'canary-client',
                membershipId: 'membership',
                signingKey: keys.signingKey,
                encryptionKey: keys.encryptionKey,
                issuedAt: 1_800_000_000,
            },
            ed25519Signer(controllerSecret)
        )
        return {
            controllerId,
            accessClientId: 'canary-client',
            membershipId: 'membership',
            grant,
            controllerSigningKey: b64urlEncode(controllerSigningKey),
            ...(await signControllerEncryptionKey(
                ed25519Signer(controllerSecret),
                {
                    controllerId,
                    identityKey: controllerSigningKey,
                    encryptionKey: controllerEncryptionKey,
                }
            )),
            ...overrides,
        }
    }

    it('keeps the new keys with their grant and the Controller keys', async () => {
        const keyStore = createMemoryAccessClientKeyStore()
        const enrollment = await collectChannelHandoff({
            controllerId,
            keys: canaryKeys,
            keyStore,
            grant: await handedOff(canaryKeys),
        })
        assert.equal(enrollment.accessClientId, 'canary-client')
        assert.deepEqual(enrollment.controllerSigningKey, controllerSigningKey)
        assert.deepEqual(
            enrollment.controllerEncryptionKey,
            controllerEncryptionKey
        )
        const kept = await keyStore.load(controllerId)
        assert.deepEqual(kept?.enrollment, enrollment)
        assert.equal(kept?.keys, canaryKeys)
    })

    it('refuses an encryption key the Controller did not sign', async () => {
        const approverKey = x25519PublicKey(new Uint8Array(32).fill(61))
        const signedByImpostor = await signControllerEncryptionKey(
            ed25519Signer(new Uint8Array(32).fill(9)),
            {
                controllerId,
                identityKey: controllerSigningKey,
                encryptionKey: controllerEncryptionKey,
            }
        )
        const tampered = [
            { controllerEncryptionKey: b64urlEncode(approverKey) },
            {
                controllerEncryptionKeySignature:
                    signedByImpostor.controllerEncryptionKeySignature,
            },
            { controllerEncryptionKeySignature: 'not-a-signature' },
        ]
        for (const overrides of tampered) {
            const keyStore = createMemoryAccessClientKeyStore()
            await assert.rejects(
                collectChannelHandoff({
                    controllerId,
                    keys: canaryKeys,
                    keyStore,
                    grant: await handedOff(canaryKeys, overrides),
                }),
                { code: 'invalid_grant' }
            )
            assert.equal(await keyStore.load(controllerId), null)
        }
    })

    it('refuses a grant for other keys, another Home, or Controller keys that are not its own', async () => {
        const otherKeys = accessClientKeysFromSecrets(
            new Uint8Array(32).fill(51),
            new Uint8Array(32).fill(52)
        )
        const impostor = ed25519PublicKey(new Uint8Array(32).fill(9))
        const refused = [
            {
                controllerId,
                grant: await handedOff(otherKeys),
            },
            {
                controllerId: HOME_A,
                grant: await handedOff(canaryKeys),
            },
            {
                controllerId,
                grant: await handedOff(canaryKeys, {
                    controllerSigningKey: b64urlEncode(impostor),
                }),
            },
            {
                controllerId,
                grant: await handedOff(canaryKeys, {
                    controllerEncryptionKey: 'not-a-key',
                }),
            },
        ]
        for (const { controllerId: expected, grant } of refused) {
            const keyStore = createMemoryAccessClientKeyStore()
            await assert.rejects(
                collectChannelHandoff({
                    controllerId: expected,
                    keys: canaryKeys,
                    keyStore,
                    grant,
                }),
                { code: 'invalid_grant' }
            )
            assert.equal(await keyStore.load(expected), null)
        }
    })
})
