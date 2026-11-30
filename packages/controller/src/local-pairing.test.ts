// `pairLocally` against a LAN Controller over real HTTP, with Convex faked:
// the signed start is checked against the registered key before anything
// secret is made or sent (ADR-0039).

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    ed25519PublicKey,
    verifyGrant,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import {
    type AccessClientKeyStore,
    createMemoryAccessClientKeyStore,
} from './access-client-keys.ts'
import {
    FakeLanController,
    type FakeLanControllerOptions,
} from './fake-lan-controller.ts'
import {
    decodeRegisteredKey,
    type LocalPairingStep,
    type PairLocallyInput,
    pairLocally,
} from './local-pairing.ts'

const TOKEN = 'user_kitchen'

let controller: FakeLanController | undefined

afterEach(() => {
    controller?.stop()
    controller = undefined
})

async function home(options: FakeLanControllerOptions = {}) {
    controller = await new FakeLanController(options).start()
    return controller
}

/** Convex stores the identity key as standard base64, padded. */
function convexKey(key: Uint8Array): string {
    return Buffer.from(key).toString('base64')
}

function input(
    lan: FakeLanController,
    overrides: Partial<PairLocallyInput> = {}
) {
    const generated: AccessClientKeyStore = createMemoryAccessClientKeyStore()
    const calls = { lookups: [] as string[], tokens: 0, keys: 0 }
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
        lookupController: async (controllerId) => {
            calls.lookups.push(controllerId)
            return { publicKey: convexKey(lan.signingKey) }
        },
        sessionToken: async () => {
            calls.tokens += 1
            return TOKEN
        },
        pollIntervalMs: 1,
        onStep: (step) => steps.push(step),
        ...overrides,
    }
    return { value, calls, steps, keyStore }
}

const paths = (lan: FakeLanController) =>
    lan.requests.map(
        (r) =>
            `${r.method} ${r.path.replace(/(runs|approvals)\/[^/]+/, '$1/:id')}`
    )

describe('pairLocally', () => {
    it('pairs, pinning the keys of the start it verified against Convex', async () => {
        const lan = await home()
        const { value, calls, steps, keyStore } = input(lan)

        const { enrollment } = await pairLocally(lan.baseUrl, value)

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
        assert.deepEqual(calls.lookups, [lan.controllerId])
        assert.deepEqual(lan.sessionTokens, [TOKEN])
        // The token only travels sealed.
        assert.equal(JSON.stringify(lan.requests).includes(TOKEN), false)
        assert.deepEqual(paths(lan), [
            'POST /api/pairing/runs',
            'POST /api/pairing/runs/:id/pair',
        ])
        assert.deepEqual(
            steps.map((s) => s.step),
            ['verifyingController', 'pairing']
        )
    })

    it('reads the registered key in either base64 alphabet', () => {
        const key = new Uint8Array(32).map((_, i) => 250 - i)
        const standard = Buffer.from(key).toString('base64')
        assert.match(standard, /[+/=]/)
        assert.deepEqual(decodeRegisteredKey(standard), key)
        assert.deepEqual(
            decodeRegisteredKey(Buffer.from(key).toString('base64url')),
            key
        )
        assert.equal(decodeRegisteredKey('not a key'), null)
    })

    it('refuses a key mismatch before any secret is made or sent', async () => {
        const lan = await home()
        const other = ed25519PublicKey(new Uint8Array(32).fill(7))
        const { value, calls, keyStore } = input(lan, {
            lookupController: async () => ({ publicKey: convexKey(other) }),
        })

        await assert.rejects(pairLocally(lan.baseUrl, value), {
            code: 'controller_key_mismatch',
        })
        assert.equal(calls.tokens, 0)
        assert.equal(calls.keys, 0)
        assert.deepEqual(paths(lan), ['POST /api/pairing/runs'])
        assert.equal(await keyStore.load(lan.controllerId), null)
    })

    it('refuses a Controller showing the registered key without holding it', async () => {
        // An impostor replays the real Controller's public key, but can only
        // sign with its own.
        const real = ed25519PublicKey(new Uint8Array(32).fill(5))
        const lan = await home({
            advertisedKeys: {
                signingKey: real,
                encryptionKey: x25519PublicKey(new Uint8Array(32).fill(6)),
            },
        })
        const { value, calls } = input(lan, {
            lookupController: async () => ({ publicKey: convexKey(real) }),
        })

        await assert.rejects(pairLocally(lan.baseUrl, value), {
            code: 'controller_key_mismatch',
        })
        assert.equal(calls.tokens, 0)
        assert.deepEqual(paths(lan), ['POST /api/pairing/runs'])
    })

    it('refuses an unregistered Controller as controller_unregistered', async () => {
        const lan = await home()
        const { value, calls } = input(lan, {
            lookupController: async () => null,
        })

        await assert.rejects(pairLocally(lan.baseUrl, value), {
            code: 'controller_unregistered',
        })
        assert.equal(calls.tokens, 0)
        assert.deepEqual(paths(lan), ['POST /api/pairing/runs'])
    })

    it('refuses a start from another Home', async () => {
        const lan = await home()
        const { value, calls } = input(lan, { controllerId: 'nemu_other' })

        await assert.rejects(pairLocally(lan.baseUrl, value), {
            code: 'wrong_home',
        })
        assert.equal(calls.tokens, 0)
    })

    it('passes on the Controller refusing the Account', async () => {
        const lan = await home({ pairOutcome: { refuse: 'not_a_member' } })
        const { value, keyStore } = input(lan)

        await assert.rejects(pairLocally(lan.baseUrl, value), {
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

        const { enrollment } = await pairLocally(lan.baseUrl, value)

        assert.deepEqual(
            steps.map((s) => s.step),
            ['verifyingController', 'pairing', 'awaitingApproval']
        )
        assert.deepEqual(
            (await keyStore.load(lan.controllerId))?.enrollment,
            enrollment
        )
        assert.ok(paths(lan).includes('GET /api/pairing/approvals/:id'))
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

            await assert.rejects(pairLocally(lan.baseUrl, value), { code })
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

        await assert.rejects(pairLocally(lan.baseUrl, value), {
            code: 'pairing_cancelled',
        })
        assert.equal(await keyStore.load(lan.controllerId), null)
    })
})
