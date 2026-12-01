import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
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

function home(role: 'owner' | 'member' = 'owner') {
    return new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
        role,
    })
}

const refusedWith = (code: string) => (error: unknown) =>
    error instanceof ApiError && error.code === code

for (const via of ['lan', 'relay'] as const) {
    describe(`Service log snapshot over ${via}`, () => {
        it('gives an Owner the redacted lines and the truncated flag', async () => {
            const controller = home()
            controller.serviceLog = {
                lines: ['zigbee started', 'coordinator [redacted]'],
                truncated: true,
            }
            const connection = await connected(via, controller)

            const snapshot = await connection.getServiceLog({
                service: 'zigbee',
                since: '2026-11-30T10:00:00Z',
            })

            assert.deepEqual(snapshot, {
                lines: ['zigbee started', 'coordinator [redacted]'],
                truncated: true,
            })
            assert.deepEqual(controller.serviceLogRequests, [
                { via, service: 'zigbee', since: '2026-11-30T10:00:00Z' },
            ])
        })

        it('refuses a Member', async () => {
            const controller = home('member')
            const connection = await connected(via, controller)

            await assert.rejects(
                connection.getServiceLog({ service: 'core' }),
                refusedWith('owner_required')
            )
            assert.deepEqual(controller.serviceLogRequests, [])
        })

        it('says when the Log reader is unavailable, and stays connected', async () => {
            const controller = home()
            controller.logReaderAvailable = false
            const connection = await connected(via, controller)

            await assert.rejects(
                connection.getServiceLog({ service: 'core' }),
                refusedWith('log_reader_unavailable')
            )
            assert.equal(connection.getStatus().mode, via)
        })
    })
}
