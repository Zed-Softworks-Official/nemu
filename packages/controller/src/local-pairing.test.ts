// Local pairing as handshakes on a Local link: the signed start's key must
// derive the Controller ID before anything secret is made or sent
// (ADR-0039, ADR-0041). No Convex is involved.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    deriveControllerId,
    ed25519PublicKey,
    verifyGrant,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import {
    type AccessClientKeyStore,
    createMemoryAccessClientKeyStore,
} from './access-client-keys.ts'
import {
    FakePairingController,
    type FakePairingControllerOptions,
} from './fake-pairing-controller.ts'
import { pairOverLocalLink } from './local-link-pairing.ts'
import type { LocalPairingStep, PairLocallyInput } from './local-pairing.ts'
import { FakeLinkController } from './transports/fake-local-link.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'

const TOKEN = 'user_kitchen'

const links: LocalLink[] = []

afterEach(() => {
    for (const link of links.splice(0)) link.close()
})

async function home(options: FakePairingControllerOptions = {}) {
    return new FakePairingController(options)
}

/** Pairs over a new Local link to `lan`. */
function pairLocally(lan: FakePairingController, input: PairLocallyInput) {
    const core = new FakeLinkController({ pairing: lan })
    const link = new LocalLink(dataChannelPipe(core.connect()))
    links.push(link)
    return pairOverLocalLink(link, input)
}

function input(
    lan: FakePairingController,
    overrides: Partial<PairLocallyInput> = {}
) {
    const generated: AccessClientKeyStore = createMemoryAccessClientKeyStore()
    const calls = { templates: [] as string[], keys: 0 }
    const steps: LocalPairingStep[] = []
    const keyStore: AccessClientKeyStore = {
        ...generated,
        generate: () => {
            calls.keys += 1
            return generated.generate()
        },
        save: (record) => generated.save(record),
        load: (id) => generated.load(id),
        clear: (id) => generated.clear(id),
    }
    const value: PairLocallyInput = {
        controllerId: lan.controllerId,
        clientLabel: 'Kitchen phone',
        keyStore,
        getToken: async ({ template }) => {
            calls.templates.push(template)
            return TOKEN
        },
        pollIntervalMs: 1,
        onStep: (step) => steps.push(step),
        ...overrides,
    }
    return { value, calls, steps, keyStore }
}

const paths = (lan: FakePairingController) =>
    lan.handshakes.map((message) => message.type)

describe('Local pairing on a Local link', () => {
    it('shows the Recovery Key a First-Owner claim carries once, and only that claim', async () => {
        const lan = await home({ firstOwnerClaim: true })
        const shown: string[] = []
        const { value } = input(lan, {
            onRecoveryKey: (recoveryKey) => shown.push(recoveryKey),
        })

        await pairLocally(lan, value)

        assert.deepEqual(shown, [lan.recoveryKey])
        // The Owner's next Access Client is no claim, and gets none.
        lan.firstOwnerClaim = false
        await pairLocally(
            lan,
            input(lan, { onRecoveryKey: (key) => shown.push(key) }).value
        )
        assert.deepEqual(shown, [lan.recoveryKey])
    })

    it('pairs with a nemu-pairing token, pinning the keys of the start it verified', async () => {
        const lan = await home()
        const { value, calls, steps, keyStore } = input(lan)

        const enrollment = await pairLocally(lan, value)

        const record = await keyStore.load(lan.controllerId)
        assert.ok(record)
        assert.deepEqual(record.enrollment, enrollment)
        assert.deepEqual(enrollment.controllerSigningKey, lan.signingKey)
        assert.deepEqual(enrollment.controllerEncryptionKey, lan.encryptionKey)
        const grant = verifyGrant(
            enrollment.grant,
            lan.controllerId,
            lan.signingKey
        )
        assert.deepEqual(grant.signingKey, record.keys.signingKey)
        assert.deepEqual(calls.templates, ['nemu-pairing'])
        assert.deepEqual(lan.pairingTokens, [TOKEN])
        // The token only travels sealed.
        assert.equal(JSON.stringify(lan.handshakes).includes(TOKEN), false)
        assert.deepEqual(paths(lan), ['startPairing', 'pair'])
        assert.deepEqual(
            steps.map((s) => s.step),
            ['verifyingController', 'pairing']
        )
    })

    it('refuses a key that does not derive the Controller ID before any secret is made or sent', async () => {
        const other = ed25519PublicKey(new Uint8Array(32).fill(7))
        const lan = await home({ controllerId: deriveControllerId(other) })
        const { value, calls, keyStore } = input(lan)

        await assert.rejects(pairLocally(lan, value), {
            code: 'controller_id_mismatch',
        })
        assert.deepEqual(calls.templates, [])
        assert.equal(calls.keys, 0)
        assert.deepEqual(paths(lan), ['startPairing'])
        assert.equal(await keyStore.load(lan.controllerId), null)
    })

    it('refuses a Controller showing the real key without holding it', async () => {
        // An impostor replays the real Controller's public key, but can only
        // sign with its own.
        const real = ed25519PublicKey(new Uint8Array(32).fill(5))
        const lan = await home({
            controllerId: deriveControllerId(real),
            advertisedKeys: {
                signingKey: real,
                encryptionKey: x25519PublicKey(new Uint8Array(32).fill(6)),
            },
        })
        const { value, calls } = input(lan)

        await assert.rejects(pairLocally(lan, value), {
            code: 'controller_id_mismatch',
        })
        assert.deepEqual(calls.templates, [])
        assert.deepEqual(paths(lan), ['startPairing'])
    })

    it('refuses a start from another Home', async () => {
        const lan = await home()
        const { value, calls } = input(lan, {
            controllerId: deriveControllerId(new Uint8Array(32).fill(9)),
        })

        await assert.rejects(pairLocally(lan, value), {
            code: 'wrong_home',
        })
        assert.deepEqual(calls.templates, [])
    })

    it('passes on the Controller refusing the Account', async () => {
        const lan = await home({ pairOutcome: { refuse: 'not_a_member' } })
        const { value, keyStore } = input(lan)

        await assert.rejects(pairLocally(lan, value), {
            code: 'not_a_member',
        })
        assert.equal(await keyStore.load(lan.controllerId), null)
    })

    it('waits on an approval and keeps the grant it collects', async () => {
        const lan = await home({ pairOutcome: 'awaitingApproval' })
        const { value, steps, keyStore } = input(lan, {
            onStep(step) {
                steps.push(step)
                if (step.step === 'awaitingApproval') {
                    setTimeout(() => lan.decide(step.approvalId, 'approved'), 5)
                }
            },
        })

        const enrollment = await pairLocally(lan, value)

        assert.deepEqual(
            steps.map((s) => s.step),
            ['verifyingController', 'pairing', 'awaitingApproval']
        )
        assert.deepEqual(
            (await keyStore.load(lan.controllerId))?.enrollment,
            enrollment
        )
        assert.ok(paths(lan).includes('getApprovalStatus'))
    })

    for (const [decision, code] of [
        ['denied', 'approval_denied'],
        ['expired', 'approval_expired'],
    ] as const) {
        it(`ends an approval wait that is ${decision}`, async () => {
            const lan = await home({ pairOutcome: 'awaitingApproval' })
            const { value, keyStore } = input(lan, {
                onStep(step) {
                    if (step.step === 'awaitingApproval') {
                        lan.decide(step.approvalId, decision)
                    }
                },
            })

            await assert.rejects(pairLocally(lan, value), { code })
            assert.equal(await keyStore.load(lan.controllerId), null)
        })
    }

    it('stops waiting when aborted', async () => {
        const lan = await home({ pairOutcome: 'awaitingApproval' })
        const abort = new AbortController()
        const { value, keyStore } = input(lan, {
            signal: abort.signal,
            pollIntervalMs: 60_000,
            onStep(step) {
                if (step.step === 'awaitingApproval') abort.abort()
            },
        })

        await assert.rejects(pairLocally(lan, value), {
            code: 'pairing_cancelled',
        })
        assert.equal(await keyStore.load(lan.controllerId), null)
    })
})
