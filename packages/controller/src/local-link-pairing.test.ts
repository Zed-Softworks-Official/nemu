// Pairing and First-Owner claims over a Local link (ADR-0044): the browser's
// WebRTC link is set up through a fake Convex setup mailbox whose answer
// Core signs, and the pairing runs as handshakes on that link to a fake
// Controller that pairs with the same rules as Core.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { verifyGrant } from '@nemu/protocol/relay-crypto'
import type { ConvexReactClient } from 'convex/react'
import { ConvexError } from 'convex/values'
import { createMemoryAccessClientKeyStore } from './access-client-keys.ts'
import {
    type AccessClientPairingState,
    createAccessClientPairing,
} from './access-client-pairing.ts'
import {
    claimLinkControllerId,
    controllersOnYourNetwork,
} from './claim-discovery.ts'
import {
    FakePairingController,
    type FakePairingControllerOptions,
} from './fake-pairing-controller.ts'
import {
    pairOverLocalLink,
    recoverOverLocalLink,
} from './local-link-pairing.ts'
import {
    FakeLinkController,
    FakeLinkSetup,
    FakePeerConnection,
} from './transports/fake-local-link.ts'
import type { LocalLink } from './transports/local-link.ts'
import {
    convexLocalLinkSetup,
    type LocalLinkSetupApi,
    openWebRtcLink,
} from './transports/local-link-open.ts'

const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)
const TOKEN = 'user_owner'
const SITE = 'https://example.convex.site'

const links: LocalLink[] = []
afterEach(() => {
    for (const link of links.splice(0)) link.close()
})

function home(options: FakePairingControllerOptions = {}) {
    const pairing = new FakePairingController(options)
    const core = new FakeLinkController({ pairing })
    const setup = new FakeLinkSetup({
        controllerId: pairing.controllerId,
        signingSecret: pairing.signingSecret,
    })
    const peers: FakePeerConnection[] = []
    const open = async (controllerId: string, signal: AbortSignal) => {
        const link = await openWebRtcLink({
            controllerId,
            setup,
            signal,
            answerPollMs: 1,
            createPeerConnection: () => {
                const peer = new FakePeerConnection(core)
                peers.push(peer)
                return peer
            },
        })
        links.push(link)
        return link
    }
    return { pairing, core, setup, peers, open }
}

function claim(
    controllerId: string,
    open: ReturnType<typeof home>['open'],
    onAwaitingApproval?: (approvalId: string) => void
) {
    const keyStore = createMemoryAccessClientKeyStore()
    const tokens: string[] = []
    const pairing = createAccessClientPairing({
        home: { controllerId, name: 'Beach House' },
        keyStore,
        openLocalLink: (signal) => open(controllerId, signal),
        linkTimeoutMs: 500,
        pairOnLocalLink: async (link, staging, progress) => {
            await pairOverLocalLink(link, {
                ...progress,
                controllerId,
                clientLabel: 'Kitchen browser',
                getToken: async ({ template }) => {
                    tokens.push(template)
                    return TOKEN
                },
                keyStore: staging,
                pollIntervalMs: 1,
            })
        },
    })
    const states: AccessClientPairingState[] = []
    pairing.subscribe((state) => {
        states.push(state)
        if (state.phase === 'awaitingApproval') {
            onAwaitingApproval?.(state.approvalId)
        }
    })
    return { pairing, keyStore, states, tokens }
}

describe('A First-Owner claim over a Local link', () => {
    it('claims the Controller a claim link names', async () => {
        const { pairing: controller, setup, open } = home()
        const controllerId = claimLinkControllerId(
            `?controller=${controller.controllerId}`
        )
        assert.equal(controllerId, controller.controllerId)

        const run = claim(controllerId ?? '', open)
        await run.pairing.start()

        assert.deepEqual(run.pairing.getState(), {
            phase: 'paired',
            controllerId: controller.controllerId,
            method: 'lan',
        })
        const record = await run.keyStore.load(controller.controllerId)
        assert.ok(record)
        verifyGrant(
            record.enrollment.grant,
            controller.controllerId,
            controller.signingKey
        )
        assert.deepEqual(
            setup.offers.map((offer) => offer.controllerId),
            [controller.controllerId]
        )
        assert.deepEqual(
            controller.handshakes.map((message) => message.type),
            ['startPairing', 'pair']
        )
        // The pairing token crossed the link only sealed.
        assert.equal(
            JSON.stringify(controller.handshakes).includes(TOKEN),
            false
        )
    })

    it('claims a Controller from the "on your network" listing', async () => {
        const { pairing: controller, open } = home()
        const requests: Array<{ url: string; authorization: string | null }> =
            []
        const listed = await controllersOnYourNetwork({
            siteUrl: SITE,
            token: 'convex-session',
            fetch: async (url, init) => {
                requests.push({
                    url: String(url),
                    authorization: new Headers(init?.headers).get(
                        'authorization'
                    ),
                })
                return Response.json({
                    controllers: [
                        { controllerId: controller.controllerId, name: 'Nemu' },
                        { controllerId: 'not-a-controller', name: 'Junk' },
                    ],
                })
            },
        })

        assert.deepEqual(listed, [
            { controllerId: controller.controllerId, name: 'Nemu' },
        ])
        assert.deepEqual(requests, [
            {
                url: `${SITE}/controllers/on-your-network`,
                authorization: 'Bearer convex-session',
            },
        ])

        const [first] = listed
        const run = claim(first?.controllerId ?? '', open)
        await run.pairing.start()
        assert.equal(run.pairing.getState().phase, 'paired')
    })

    it('refuses the claim when the signed answer does not match', async () => {
        const { pairing: controller, setup, open, peers } = home()
        setup.impostor = true

        const run = claim(controller.controllerId, open)
        await run.pairing.start()

        const state = run.pairing.getState()
        assert.equal(state.phase, 'failed')
        assert.equal(
            state.phase === 'failed' ? state.reason : null,
            'controller_id_mismatch'
        )
        // Nothing reached the Controller, and nothing secret was made.
        assert.deepEqual(controller.handshakes, [])
        assert.deepEqual(run.tokens, [])
        assert.equal(await run.keyStore.load(controller.controllerId), null)
        assert.equal(peers[0]?.closed, true)
    })

    it('says the Home is not on this network when no link opens', async () => {
        const { pairing: controller, core, open } = home()
        core.reachable = false

        const run = claim(controller.controllerId, open)
        await run.pairing.start()

        const state = run.pairing.getState()
        assert.equal(
            state.phase === 'failed' ? state.reason : null,
            'not_on_home_network'
        )
    })

    it('says to finish install first when Nemu cloud does not know the Controller yet', async () => {
        const { pairing: controller } = home()
        const convex = {
            mutation: async () => {
                throw new ConvexError({ code: 'unknown_controller' })
            },
            query: async () => null,
        } as unknown as ConvexReactClient
        const setup = convexLocalLinkSetup(convex, {
            postOffer: 'setup:postOffer',
            answer: 'setup:answer',
        } as unknown as LocalLinkSetupApi)
        const core = new FakeLinkController({ pairing: controller })

        const run = claim(controller.controllerId, (controllerId, signal) =>
            openWebRtcLink({
                controllerId,
                setup,
                signal,
                createPeerConnection: () => new FakePeerConnection(core),
            })
        )
        await run.pairing.start()

        const state = run.pairing.getState()
        assert.equal(
            state.phase === 'failed' ? state.reason : null,
            'controller_unregistered'
        )
    })
})

describe('Pairing over a Local link', () => {
    it('accepts an Invitation, or pairs an Owner, with a signed start', async () => {
        const { pairing: controller, open } = home()
        const run = claim(controller.controllerId, open)

        await run.pairing.start()

        assert.deepEqual(
            [...new Set(run.states.map((state) => state.phase))],
            ['idle', 'discovering', 'verifyingController', 'pairing', 'paired']
        )
        assert.deepEqual(run.tokens, ['nemu-pairing'])
    })

    it('waits for approval and keeps the grant once approved', async () => {
        const { pairing: controller, open } = home({
            pairOutcome: 'awaitingApproval',
        })
        const run = claim(controller.controllerId, open, (approvalId) =>
            setTimeout(() => controller.decide(approvalId, 'approved'), 5)
        )

        await run.pairing.start()

        assert.equal(run.pairing.getState().phase, 'paired')
        assert.ok(
            run.states.some((state) => state.phase === 'awaitingApproval')
        )
        assert.ok(
            controller.handshakes.some(
                (message) => message.type === 'getApprovalStatus'
            )
        )
        assert.ok(await run.keyStore.load(controller.controllerId))
    })

    it('ends when the approval is denied', async () => {
        const { pairing: controller, open } = home({
            pairOutcome: 'awaitingApproval',
        })
        const run = claim(controller.controllerId, open, (approvalId) =>
            controller.decide(approvalId, 'denied')
        )

        await run.pairing.start()

        const state = run.pairing.getState()
        assert.equal(
            state.phase === 'failed' ? state.reason : null,
            'approval_denied'
        )
        assert.equal(await run.keyStore.load(controller.controllerId), null)
    })

    it('passes on the Controller refusing the Account', async () => {
        const { pairing: controller, open } = home({
            pairOutcome: { refuse: 'not_a_member' },
        })
        const run = claim(controller.controllerId, open)

        await run.pairing.start()

        const state = run.pairing.getState()
        assert.equal(
            state.phase === 'failed' ? state.reason : null,
            'not_a_member'
        )
    })

    it('recovers an Owner with the Recovery Key', async () => {
        const { pairing: controller, open } = home({
            recoveryKey: RECOVERY_KEY,
        })
        const keyStore = createMemoryAccessClientKeyStore()
        const link = await open(
            controller.controllerId,
            AbortSignal.timeout(5_000)
        )

        const enrollment = await recoverOverLocalLink(link, {
            controllerId: controller.controllerId,
            recoveryKey: RECOVERY_KEY,
            clientLabel: 'Kitchen browser',
            getToken: async () => TOKEN,
            keyStore,
        })

        assert.deepEqual(
            (await keyStore.load(controller.controllerId))?.enrollment,
            enrollment
        )
        assert.deepEqual(
            controller.handshakes.map((message) => message.type),
            ['startPairing', 'exchangePairingKeys', 'confirmPairing']
        )
    })

    it('refuses a wrong Recovery Key', async () => {
        const { pairing: controller, open } = home({
            recoveryKey: RECOVERY_KEY,
        })
        const link = await open(
            controller.controllerId,
            AbortSignal.timeout(5_000)
        )

        await assert.rejects(
            recoverOverLocalLink(link, {
                controllerId: controller.controllerId,
                recoveryKey: '0000-0000-0000-0000-0000-0000-0000-0000',
                clientLabel: 'Kitchen browser',
                getToken: async () => TOKEN,
                keyStore: createMemoryAccessClientKeyStore(),
            }),
            { code: 'invalid_recovery_key' }
        )
    })
})
