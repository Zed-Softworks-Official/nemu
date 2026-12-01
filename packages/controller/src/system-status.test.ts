import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError, type SystemStatus } from '@nemu/protocol'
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
    return new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
    })
}

const overheating: SystemStatus['host'] = {
    cpu: { value: 12.5, unit: 'percent', level: 'ok' },
    cpuTemperature: { value: 81, unit: 'celsius', level: 'critical' },
    memoryUsed: { value: null, unit: 'bytes', level: 'unavailable' },
    memoryTotal: { value: null, unit: 'bytes', level: 'unavailable' },
}

for (const via of ['lan', 'relay'] as const) {
    describe(`System status over ${via}`, () => {
        for (const role of ['owner', 'member'] as const) {
            it(`gives ${role === 'owner' ? 'an Owner' : 'a Member'} the Controller's readings`, async () => {
                const controller = home()
                controller.role = role
                controller.systemStatus.host = overheating
                const connection = await connected(via, controller)

                const status = await connection.getSystemStatus()

                assert.deepEqual(status.host, overheating)
                assert.deepEqual(status, controller.systemStatus)
                assert.deepEqual(controller.systemStatusRequests, [via])
            })
        }

        it('refuses an inactive Membership', async () => {
            const controller = home()
            const connection = await connected(via, controller)
            controller.membershipActive = false
            await assert.rejects(
                connection.getSystemStatus(),
                (error: unknown) =>
                    error instanceof ApiError &&
                    error.code === 'inactive_membership'
            )
            assert.equal(connection.getStatus().mode, via)
        })
    })
}

describe('System status while unreachable', () => {
    it('is not read when the Controller is offline', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        controller.goOffline()
        await connection.reprobe()
        await assert.rejects(connection.getSystemStatus())
        assert.deepEqual(controller.systemStatusRequests, [])
    })

    it('falls back to the Relay when a read over LAN fails', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        controller.lanReachable = false
        for (const transport of controller.connectedTransports()) {
            transport.fail()
        }
        await assert.rejects(connection.getSystemStatus())
        assert.equal(connection.getStatus().mode, 'relay')
        assert.deepEqual(
            await connection.getSystemStatus(),
            controller.systemStatus
        )
    })

    it('reports the Controller unreachable when a read over the Relay finds it silent', async () => {
        const controller = home()
        const connection = await connected('relay', controller)
        controller.goOffline()
        await assert.rejects(connection.getSystemStatus())
        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'reached',
            relay: true,
        })
    })

    it('reports the Controller unreachable when a read over LAN fails and the Relay finds nothing', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        controller.goOffline()
        await assert.rejects(connection.getSystemStatus())
        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'reached',
            relay: true,
        })
    })
})
