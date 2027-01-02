import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { RELAY_PLAN_REQUIRED_ERROR_CODE } from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import { waitForOutcome } from './home-backups.ts'
import { createMemoryRelayCounter } from './relay-counter.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'
import {
    FAKE_HOME_ID,
    FAKE_RELAY_API,
    FakeRelayMailbox,
} from './transports/fake-relay-mailbox.ts'
import { RelayTransport } from './transports/relay.ts'

const TICK_MS = 10_000
const HOUR_MS = 60 * 60_000

const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
    mock.timers.reset()
})

function uncoveredHome({ lanReachable = false } = {}) {
    const home = new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
        lanReachable,
        relayCovered: false,
    })
    const connectors = fakeControllerConnectors(home)
    let localLinkTries = 0
    const connection = new ControllerConnection({
        controllerId: home.controllerId,
        accessClientKeyStore: fakeAccessClientKeyStore({
            [home.controllerId]: 'client-a',
        }),
        localLinkDeadline: () => new AbortController().signal,
        connectors: {
            ...connectors,
            createLocalLinkTransport: (options) => {
                localLinkTries += 1
                return connectors.createLocalLinkTransport(options)
            },
        },
    })
    connections.push(connection)
    return { home, connection, localLinkTries: () => localLinkTries }
}

async function settle() {
    await new Promise((resolve) => setImmediate(resolve))
}

async function pass(ms: number) {
    for (let passed = 0; passed < ms; passed += TICK_MS) {
        mock.timers.tick(TICK_MS)
        await settle()
    }
}

function useFakeTime() {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
}

describe('A Home whose Relay needs a Plan', () => {
    it('is its own state, apart from an unreachable Controller', async () => {
        const { connection } = uncoveredHome()
        await connection.start()
        assert.equal(connection.getStatus().mode, 'planRequired')
        assert.equal(connection.getUnreachable(), null)
    })

    it('asks the Relay once every 5 minutes at most while left open', async () => {
        useFakeTime()
        const { home, connection, localLinkTries } = uncoveredHome()
        await connection.start()
        assert.equal(home.relayRefusals, 1)

        await pass(5 * 60_000 - TICK_MS)
        assert.equal(home.relayRefusals, 1)

        await pass(HOUR_MS - 5 * 60_000 + TICK_MS)
        assert.equal(home.relayRefusals, 13)
        assert.ok(localLinkTries() >= 55, `${localLinkTries()} tries`)
        assert.equal(connection.getStatus().mode, 'planRequired')
    })

    it('tells its listeners once, not on every retry', async () => {
        useFakeTime()
        const { connection } = uncoveredHome()
        await connection.start()
        const seen: string[] = []
        connection.subscribeStatus(({ mode }) => seen.push(mode))
        await pass(HOUR_MS)
        assert.deepEqual(seen, ['planRequired'])
    })

    it('comes back by itself on the Home network', async () => {
        useFakeTime()
        const { home, connection } = uncoveredHome()
        await connection.start()
        home.lanReachable = true
        await pass(TICK_MS)
        assert.equal(connection.getStatus().mode, 'lan')
        assert.equal(home.relayRefusals, 1)
    })

    it('uses the Relay on its own once the Home is covered', async () => {
        useFakeTime()
        const { home, connection } = uncoveredHome()
        await connection.start()
        home.relayCovered = true
        await pass(5 * 60_000)
        assert.equal(connection.getStatus().mode, 'relay')
    })

    it('asks the Relay at once when the person reconnects', async () => {
        const { home, connection } = uncoveredHome()
        await connection.start()
        home.relayCovered = true
        await connection.reprobe({ recheckPlan: true })
        assert.equal(connection.getStatus().mode, 'relay')
    })

    it('does not ask the Relay on every pass of a wait that reconnects', async () => {
        const { home, connection } = uncoveredHome()
        await connection.start()
        let passes = 0
        await assert.rejects(
            waitForOutcome(
                async (): Promise<string | null> => {
                    passes += 1
                    throw new Error('not connected')
                },
                (outcome): outcome is string => outcome !== null,
                {
                    pollIntervalMs: 1,
                    timeoutMs: 50,
                    reconnect: () => connection.reprobe(),
                },
                () => false
            )
        )
        assert.ok(passes > 3, `${passes} passes`)
        assert.equal(home.relayRefusals, 1)
    })

    it('leaves the Home network without asking the Relay again and again', async () => {
        const { home, connection } = uncoveredHome({ lanReachable: true })
        await connection.start()
        assert.equal(connection.getStatus().mode, 'lan')
        for (let trip = 0; trip < 3; trip++) {
            home.lanReachable = false
            await connection.getDevices().catch(() => {})
            assert.equal(connection.getStatus().mode, 'planRequired')
            home.lanReachable = true
            await connection.reprobe()
            assert.equal(connection.getStatus().mode, 'lan')
        }
        assert.equal(home.relayRefusals, 1)
    })

    it('says offline once this device has lost the Relay as well', async () => {
        const { home, connection } = uncoveredHome()
        await connection.start()
        home.clientNetwork.relay = false
        await connection.reprobe({ recheckPlan: true })
        assert.equal(connection.getStatus().mode, 'offline')
    })
})

describe('A Home that loses coverage while it is open', () => {
    async function openOverRelay() {
        const mailbox = new FakeRelayMailbox()
        await mailbox.pair()
        const connection = new ControllerConnection({
            controllerId: FAKE_HOME_ID,
            accessClientKeyStore: mailbox.keyStore,
            connectors: {
                createLocalLinkTransport: () => null,
                createRelayTransport: ({ controllerId }) =>
                    new RelayTransport({
                        convex: mailbox.convex,
                        api: FAKE_RELAY_API,
                        controllerId,
                        keyStore: mailbox.keyStore,
                        counter: createMemoryRelayCounter(),
                        pollIntervalMs: 1,
                        watchRenewalMs: 20,
                    }),
            },
        })
        connections.push(connection)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'relay')
        mailbox.covered = false
        return { mailbox, connection }
    }

    const wait = (ms: number) =>
        new Promise((resolve) => setTimeout(resolve, ms))

    it('reports the refused Command and stops every Relay request', async () => {
        const { mailbox, connection } = await openOverRelay()
        await assert.rejects(
            connection.sendCommand({
                deviceId: 'lamp',
                payload: { state: 'ON' },
            }),
            { name: 'ApiError', code: RELAY_PLAN_REQUIRED_ERROR_CODE }
        )
        assert.equal(connection.getStatus().mode, 'planRequired')

        await wait(10)
        const polls = mailbox.queried.length
        await wait(100)
        assert.equal(mailbox.queried.length, polls)
        assert.equal(mailbox.planRefusals, 1)
    })

    it('notices without the person doing anything', async () => {
        const { mailbox, connection } = await openOverRelay()
        await wait(200)
        assert.equal(connection.getStatus().mode, 'planRequired')
        assert.equal(mailbox.planRefusals, 1)
    })
})
