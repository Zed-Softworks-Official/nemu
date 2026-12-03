// Path selection (ADR-0044): the connection tries a Local link first, falls
// back to the Relay when none opens in time, keeps retrying the link in the
// background while on the Relay, and switches back once one opens. Both
// paths reach the same sealing Controller, with one request counter.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ControllerConnection } from './connection.ts'
import { createMemoryRelayCounter } from './relay-counter.ts'
import {
    FakeLinkController,
    FakePeerConnection,
} from './transports/fake-local-link.ts'
import {
    FAKE_HOME_ID,
    FAKE_RELAY_API,
    type FakeAnswer,
    FakeRelayMailbox,
} from './transports/fake-relay-mailbox.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'
import { openWebRtcLink } from './transports/local-link-open.ts'
import { RelayTransport } from './transports/relay.ts'

const answer: FakeAnswer = (message) => {
    switch (message.type) {
        case 'watchCapabilityChanges':
            return { type: 'capabilityWatchAck' }
        case 'getDevices':
            return { type: 'devices', devices: [] }
        default:
            return undefined
    }
}

const connections: ControllerConnection[] = []
afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

async function until(condition: () => boolean, timeoutMs = 3_000) {
    const started = Date.now()
    while (!condition()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('condition not met in time')
        }
        await new Promise((resolve) => setTimeout(resolve, 2))
    }
}

async function home() {
    const controller = new FakeRelayMailbox({ answer })
    await controller.pair()
    const core = new FakeLinkController({ envelopes: controller })
    let opened = 0
    const counter = createMemoryRelayCounter()
    const connect = (
        overrides: Partial<
            ConstructorParameters<typeof ControllerConnection>[0]
        > = {}
    ) => {
        const connection = new ControllerConnection({
            controllerId: FAKE_HOME_ID,
            accessClientKeyStore: controller.keyStore,
            reprobeIntervalMs: 10,
            localLinkRetryMs: 40,
            // Generous, so a link that opens never races it on a busy test
            // machine. A test that waits it out ends it through
            // `localLinkDeadline`.
            localLinkTimeoutMs: 2_000,
            connectors: {
                openLocalLink: async () => {
                    opened += 1
                    return new LocalLink(dataChannelPipe(core.connect()))
                },
                createRelayTransport: ({ controllerId }) =>
                    new RelayTransport({
                        convex: controller.convex,
                        api: FAKE_RELAY_API,
                        controllerId,
                        keyStore: controller.keyStore,
                        counter,
                        pollIntervalMs: 1,
                    }),
            },
            ...overrides,
        })
        connections.push(connection)
        return connection
    }
    return { controller, core, connect, attempts: () => opened }
}

describe('Choosing a path to the Controller', () => {
    it('uses a Local link first, with nothing crossing Convex', async () => {
        const { controller, core, connect } = await home()
        const connection = connect()

        await connection.start()

        assert.equal(connection.getStatus().mode, 'lan')
        assert.deepEqual(await connection.getDevices(), [])
        assert.equal(core.open, 1)
        assert.deepEqual(controller.wire, [])
    })

    it('falls back to the Relay once no link opens in time', async () => {
        const { controller, core, connect } = await home()
        // The browser posts its offer, but no Controller on this network
        // picks it up.
        const offers: string[] = []
        const setup = {
            postOffer: async ({ offer }: { offer: string }) => {
                offers.push(offer)
                return `setup-${offers.length}`
            },
            answer: async () => null,
        }
        const timeout = new AbortController()
        const connection = connect({
            localLinkDeadline: () => timeout.signal,
            connectors: {
                openLocalLink: ({ controllerId, signal }) =>
                    openWebRtcLink({
                        controllerId,
                        signal,
                        setup,
                        answerPollMs: 1,
                        createPeerConnection: () =>
                            new FakePeerConnection(core),
                    }),
                createRelayTransport: ({ controllerId }) =>
                    new RelayTransport({
                        convex: controller.convex,
                        api: FAKE_RELAY_API,
                        controllerId,
                        keyStore: controller.keyStore,
                        pollIntervalMs: 1,
                    }),
            },
        })
        let settled = false
        const starting = connection.start().finally(() => {
            settled = true
        })
        await until(() => offers.length > 0)
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(settled, false, 'gave up on the link before its timeout')
        assert.deepEqual(controller.wire, [], 'used the Relay before its turn')

        timeout.abort()
        await starting

        assert.equal(connection.getStatus().mode, 'relay')
        assert.deepEqual(await connection.getDevices(), [])
        assert.ok(controller.wire.length > 0)
    })

    it('bounds opening the link and its first answer by one timeout', async () => {
        const { connect } = await home()
        // A link that opens, to a Controller that never answers on it. The
        // first answer gets a minute of its own, so only the timeout shared
        // with opening the link can end the wait.
        const silent = new FakeLinkController({})
        const timeout = new AbortController()
        const connection = connect({
            localLinkTimeoutMs: 60_000,
            localLinkDeadline: () => timeout.signal,
            connectors: {
                openLocalLink: async () =>
                    new LocalLink(dataChannelPipe(silent.connect())),
                createRelayTransport: () => null,
            },
        })
        let settled = false
        const starting = connection.start().finally(() => {
            settled = true
        })
        await until(() => silent.received.length > 0)
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(settled, false, 'gave up before the timeout')

        timeout.abort()
        await until(() => settled)
        await starting

        assert.notEqual(connection.getStatus().mode, 'lan')
    })

    it('gives a link waiting on Convex auth its full time once auth is ready', async () => {
        const { core, connect } = await home()
        // After a reload, the browser's offer waits for Convex auth, and by
        // the time auth is ready the first attempt's timeout has run out.
        let authReady = false
        const deadlines: AbortController[] = []
        let openLink = () => {}
        const linkOpens = new Promise<void>((resolve) => {
            openLink = resolve
        })
        const connection = connect({
            localLinkDeadline: () => {
                const deadline = new AbortController()
                deadlines.push(deadline)
                return deadline.signal
            },
            reprobeIntervalMs: 60_000,
            relayAllowed: () => authReady,
            connectors: {
                openLocalLink: async ({ signal }) => {
                    await new Promise<void>((resolve, reject) => {
                        signal.addEventListener('abort', reject, { once: true })
                        linkOpens.then(resolve)
                    })
                    return new LocalLink(dataChannelPipe(core.connect()))
                },
                createRelayTransport: () => null,
            },
        })
        const starting = connection.start()
        await until(() => deadlines.length === 1)

        authReady = true
        const reprobing = connection.authReady()
        deadlines[0]?.abort()
        openLink()
        await Promise.all([starting, reprobing])

        assert.equal(connection.getStatus().mode, 'lan')
    })

    it('retries the link in the background while on the Relay, and switches to it', async () => {
        const { core, connect, attempts } = await home()
        core.reachable = false
        const connection = connect()
        await connection.start()
        assert.equal(connection.getStatus().mode, 'relay')
        const before = attempts()

        await new Promise((resolve) => setTimeout(resolve, 100))
        // Retried on its own interval, not on every re-probe tick.
        assert.ok(attempts() - before >= 1)
        assert.ok(attempts() - before <= 3, `${attempts() - before} retries`)

        core.reachable = true
        await until(() => connection.getStatus().mode === 'lan')
        assert.equal(core.open, 1)
        assert.deepEqual(await connection.getDevices(), [])
    })

    it('falls back to the Relay when Core closes the link, then switches back', async () => {
        const { core, connect } = await home()
        const connection = connect()
        await connection.start()
        assert.equal(connection.getStatus().mode, 'lan')

        core.reachable = false
        core.closeLinks()
        await until(() => connection.getStatus().mode === 'relay')

        core.reachable = true
        await until(() => connection.getStatus().mode === 'lan')
        assert.deepEqual(await connection.getDevices(), [])
    })

    it('gives each tab its own link', async () => {
        const { core, connect } = await home()
        const first = connect()
        const second = connect()

        await Promise.all([first.start(), second.start()])

        assert.equal(first.getStatus().mode, 'lan')
        assert.equal(second.getStatus().mode, 'lan')
        assert.equal(core.open, 2)
    })
})
