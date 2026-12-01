import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError, type HealthTrend } from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

async function connected(via: 'lan' | 'relay', home: FakeController) {
    home.lanReachable = via === 'lan'
    const connection = new ControllerConnection({
        controllerId: home.controllerId,
        reprobeIntervalMs: 60_000,
        accessClientKeyStore: fakeAccessClientKeyStore({
            [home.controllerId]: 'client-a',
        }),
        lanCandidates: [home.baseUrl],
        connectors: fakeControllerConnectors(home),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

function home() {
    const controller = new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
    })
    controller.healthTrend = recorded
    return controller
}

function sample(at: string, cpuPercent: number | null) {
    return {
        at,
        cpuPercent,
        cpuTemperatureCelsius: 50,
        memoryUsedBytes: 2 * 1024 ** 3,
        diskUsedBytes: null,
    }
}

const recorded: HealthTrend = {
    samples: [
        sample('2026-11-30T12:00:00Z', null),
        sample('2026-11-30T12:01:00Z', 40),
        sample('2026-11-30T12:02:00Z', 42),
    ],
    events: [
        { service: 'zigbee', status: 'down', at: '2026-11-30T12:00:00Z' },
        { service: 'zigbee', status: 'up', at: '2026-11-30T12:01:30Z' },
    ],
}

for (const via of ['lan', 'relay'] as const) {
    describe(`Health trend over ${via}`, () => {
        for (const role of ['owner', 'member'] as const) {
            it(`gives ${role === 'owner' ? 'an Owner' : 'a Member'} the stored 24 hours`, async () => {
                const controller = home()
                controller.role = role
                const connection = await connected(via, controller)

                const trend = await connection.getHealthTrend()

                assert.deepEqual(trend, recorded)
                assert.deepEqual(controller.healthTrendRequests, [
                    { via, since: undefined },
                ])
            })
        }

        it('returns only samples and events newer than since', async () => {
            const controller = home()
            const connection = await connected(via, controller)

            const trend = await connection.getHealthTrend(
                '2026-11-30T12:01:00Z'
            )

            assert.deepEqual(trend, {
                samples: [recorded.samples[2]],
                events: [recorded.events[1]],
            })
            assert.deepEqual(controller.healthTrendRequests, [
                { via, since: '2026-11-30T12:01:00Z' },
            ])
        })

        it('reads every page of a trend longer than one reply', async () => {
            const controller = home()
            controller.healthTrendPageSize = 2
            const connection = await connected(via, controller)

            const trend = await connection.getHealthTrend()

            assert.deepEqual(trend, recorded)
            assert.deepEqual(controller.healthTrendRequests, [
                { via, since: undefined },
                { via, since: recorded.samples[1]?.at },
            ])
        })

        it('keeps the connection when the Controller answers with a refusal', async () => {
            const controller = home()
            const connection = await connected(via, controller)
            const modes: string[] = []
            connection.subscribeStatus((status) => modes.push(status.mode))
            controller.healthTrendUnreadable = true

            await assert.rejects(
                connection.getHealthTrend(),
                (error: unknown) =>
                    error instanceof ApiError && error.code === 'internal'
            )

            assert.deepEqual(modes, [via])
        })

        it('refuses an inactive Membership', async () => {
            const controller = home()
            const connection = await connected(via, controller)
            controller.membershipActive = false
            await assert.rejects(
                connection.getHealthTrend(),
                (error: unknown) =>
                    error instanceof ApiError &&
                    error.code === 'inactive_membership'
            )
        })
    })
}

describe('Health trend while unreachable', () => {
    it('is not read when the Controller is offline', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        controller.goOffline()
        await connection.reprobe()
        await assert.rejects(connection.getHealthTrend())
        assert.deepEqual(controller.healthTrendRequests, [])
    })

    for (const via of ['lan', 'relay'] as const) {
        it(`reports the Controller unreachable when a read over ${via} finds it gone`, async () => {
            const controller = home()
            const connection = await connected(via, controller)
            controller.goOffline()
            await assert.rejects(connection.getHealthTrend())
            assert.equal(connection.getStatus().mode, 'offline')
            assert.deepEqual(connection.getUnreachable(), {
                homeNetwork: 'reached',
                relay: true,
            })
        })
    }
})
