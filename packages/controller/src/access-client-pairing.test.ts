// The Access Client pairing state machine with discovery and the Controller
// faked: LAN Controllers over real HTTP. Pairing asks Convex nothing.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import {
    deriveControllerId,
    ed25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { createMemoryAccessClientKeyStore } from './access-client-keys.ts'
import {
    type AccessClientPairingOptions,
    type AccessClientPairingState,
    createAccessClientPairing,
} from './access-client-pairing.ts'
import { identifyController } from './discovery.ts'
import {
    FakeLanController,
    type FakeLanControllerOptions,
} from './fake-lan-controller.ts'
import { pairLocally } from './local-pairing.ts'

const started: FakeLanController[] = []

afterEach(() => {
    for (const lan of started.splice(0)) lan.stop()
})

async function lanController(options: FakeLanControllerOptions = {}) {
    const lan = await new FakeLanController(options).start()
    started.push(lan)
    return lan
}

function setup(
    home: FakeLanController,
    options: {
        candidates?: string[]
        overrides?: Partial<AccessClientPairingOptions>
        onAwaitingApproval?: (approvalId: string) => void
    } = {}
) {
    const keyStore = createMemoryAccessClientKeyStore()
    const pairing = createAccessClientPairing({
        home: { controllerId: home.controllerId, name: 'Beach House' },
        lanCandidates: options.candidates ?? [home.baseUrl],
        keyStore,
        identify: (baseUrl) => identifyController(baseUrl, 1_000),
        pairOnLan: async (baseUrl, staging, progress) => {
            await pairLocally(baseUrl, {
                ...progress,
                controllerId: home.controllerId,
                clientLabel: 'Kitchen phone',
                getToken: async () => 'user_kitchen',
                keyStore: staging,
                pollIntervalMs: 1,
            })
        },
        ...options.overrides,
    })
    const states: AccessClientPairingState[] = []
    pairing.subscribe((state) => {
        states.push(state)
        if (state.phase === 'awaitingApproval') {
            options.onAwaitingApproval?.(state.approvalId)
        }
    })
    return { pairing, keyStore, states }
}

const phases = (states: AccessClientPairingState[]) =>
    states.map((state) => state.phase)

function failedReason(state: AccessClientPairingState) {
    return state.phase === 'failed' ? state.reason : null
}

describe('Access Client pairing for the selected Home', () => {
    it('claims or accepts an Invitation on LAN without a code', async () => {
        const home = await lanController()
        const { pairing, keyStore, states } = setup(home)

        await pairing.start()

        assert.deepEqual(phases(states), [
            'idle',
            'discovering',
            'verifyingController',
            'pairing',
            'paired',
        ])
        const record = await keyStore.load(home.controllerId)
        assert.ok(record)
        assert.deepEqual(
            record.enrollment.controllerSigningKey,
            home.signingKey
        )
    })

    it('refuses a Controller whose key does not derive its ID before any secret is sent', async () => {
        const home = await lanController({
            controllerId: deriveControllerId(
                ed25519PublicKey(new Uint8Array(32).fill(8))
            ),
        })
        const { pairing, keyStore } = setup(home)

        await pairing.start()

        const state = pairing.getState()
        assert.equal(failedReason(state), 'controller_id_mismatch')
        assert.match(
            state.phase === 'failed' ? state.message : '',
            /isn’t your Home’s Controller/
        )
        assert.deepEqual(home.sessionTokens, [])
        assert.equal(
            home.requests.some((r) => r.path.endsWith('/pair')),
            false
        )
        assert.equal(await keyStore.load(home.controllerId), null)
    })

    it('picks this Home by controllerId among several answering Controllers', async () => {
        const neighbour = await lanController()
        const home = await lanController()
        const { pairing, keyStore } = setup(home, {
            candidates: [neighbour.baseUrl, home.baseUrl],
        })

        await pairing.start()

        assert.equal(pairing.getState().phase, 'paired')
        assert.ok(await keyStore.load(home.controllerId))
        // The neighbour answered first and was only asked who it is.
        assert.deepEqual(
            neighbour.requests.map((r) => r.path),
            ['/api/identify']
        )
    })

    it('reports a LAN with only another Home’s Controller as wrong_home', async () => {
        const neighbour = await lanController()
        const home = await lanController()
        const { pairing } = setup(home, { candidates: [neighbour.baseUrl] })

        await pairing.start()

        assert.equal(failedReason(pairing.getState()), 'wrong_home')
    })

    it('asks to finish install first when only an unregistered Controller answers', async () => {
        const home = await lanController()
        const { pairing } = setup(home, {
            overrides: {
                identify: async () => ({
                    registered: false,
                    name: 'Test Home',
                }),
            },
        })

        await pairing.start()

        const state = pairing.getState()
        assert.equal(failedReason(state), 'controller_unregistered')
        assert.match(
            state.phase === 'failed' ? state.message : '',
            /finish install/i
        )
    })

    it('asks a Member to pair at home when the Home is not on this network', async () => {
        const home = await lanController()
        const { pairing, keyStore, states } = setup(home, {
            candidates: ['http://127.0.0.1:1'],
        })

        await pairing.start()

        // Relay never pairs: a new Access Client pairs on the home network.
        assert.deepEqual(phases(states), ['idle', 'discovering', 'failed'])
        const state = pairing.getState()
        assert.equal(failedReason(state), 'not_on_home_network')
        assert.match(state.phase === 'failed' ? state.message : '', /home/i)
        assert.equal(await keyStore.load(home.controllerId), null)
    })

    it('waits for approval and pairs once approved', async () => {
        const home = await lanController({
            pairOutcome: 'awaitingApproval',
        })
        const { pairing, keyStore, states } = setup(home, {
            onAwaitingApproval: (id) =>
                setTimeout(() => home.decide(id, 'approved'), 5),
        })

        await pairing.start()

        assert.deepEqual(phases(states), [
            'idle',
            'discovering',
            'verifyingController',
            'pairing',
            'awaitingApproval',
            'paired',
        ])
        assert.ok(await keyStore.load(home.controllerId))
    })

    for (const [decision, reason] of [
        ['denied', 'approval_denied'],
        ['expired', 'approval_expired'],
    ] as const) {
        it(`reports an approval that is ${decision}`, async () => {
            const home = await lanController({
                pairOutcome: 'awaitingApproval',
            })
            const { pairing, keyStore, states } = setup(home, {
                onAwaitingApproval: (id) => home.decide(id, decision),
            })

            await pairing.start()

            assert.ok(phases(states).includes('awaitingApproval'))
            assert.equal(failedReason(pairing.getState()), reason)
            assert.equal(await keyStore.load(home.controllerId), null)
        })
    }

    for (const code of [
        'claim_window_closed',
        'not_a_member',
        'too_many_pending_approvals',
    ] as const) {
        it(`reports the Controller refusing with ${code}`, async () => {
            const home = await lanController({
                pairOutcome: { refuse: code },
            })
            const { pairing, keyStore } = setup(home)

            await pairing.start()

            assert.equal(failedReason(pairing.getState()), code)
            assert.equal(await keyStore.load(home.controllerId), null)
        })
    }

    for (const [code, message] of [
        ['invalid_account_proof', /Sign in again/],
        ['account_proof_unavailable', /can’t check your account/],
        ['invalid_pair_proof', /disagree on how to pair/],
        ['invalid_pair_request', /disagree on how to pair/],
    ] as const) {
        it(`explains Core refusing the pair request with ${code}`, async () => {
            const home = await lanController({
                pairOutcome: { refuse: code },
            })
            const { pairing, keyStore } = setup(home)

            await pairing.start()

            const state = pairing.getState()
            assert.equal(failedReason(state), 'unknown')
            assert.ok(state.phase === 'failed')
            assert.match(state.message, message)
            assert.equal(await keyStore.load(home.controllerId), null)
        })
    }

    it('reports a Controller that refuses this Access Client', async () => {
        const home = await lanController()
        const { pairing, keyStore } = setup(home, {
            overrides: {
                pairOnLan: async () => {
                    throw new ApiError(
                        'tombstoned_access_client',
                        'This Access Client was revoked',
                        403
                    )
                },
            },
        })

        await pairing.start()

        assert.equal(failedReason(pairing.getState()), 'revoked')
        assert.equal(await keyStore.load(home.controllerId), null)
    })

    it('cancelling while awaiting approval discards the staged keys', async () => {
        const home = await lanController({
            pairOutcome: 'awaitingApproval',
        })
        let approvalId = ''
        const { pairing, keyStore } = setup(home, {
            onAwaitingApproval: (id) => {
                approvalId = id
            },
        })

        const run = pairing.start()
        while (pairing.getState().phase !== 'awaitingApproval') {
            await new Promise((resolve) => setTimeout(resolve, 1))
        }
        pairing.cancel()
        assert.equal(pairing.getState().phase, 'cancelled')
        // An approval landing after the cancel changes nothing.
        home.decide(approvalId, 'approved')
        await run

        assert.equal(pairing.getState().phase, 'cancelled')
        assert.equal(await keyStore.load(home.controllerId), null)
    })

    it('cancelling after the grant arrived discards the staged keys', async () => {
        const home = await lanController()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const { pairing, keyStore } = setup(home, {
            overrides: {
                pairOnLan: async (baseUrl, staging, progress) => {
                    await pairLocally(baseUrl, {
                        ...progress,
                        controllerId: home.controllerId,
                        clientLabel: 'Kitchen phone',
                        getToken: async () => 'user_kitchen',
                        keyStore: staging,
                    })
                    await gate
                },
            },
        })

        const run = pairing.start()
        while (home.sessionTokens.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 1))
        }
        pairing.cancel()
        release()
        await run

        assert.equal(pairing.getState().phase, 'cancelled')
        assert.equal(await keyStore.load(home.controllerId), null)
    })
})
