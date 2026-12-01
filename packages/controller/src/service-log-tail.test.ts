import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError, type ServiceLogTailEndReason } from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'
import type { ServiceLogTailListener } from './transports/types.ts'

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

/** What a tail told its listener. */
function watching() {
    const seen = {
        lines: [] as string[],
        ended: [] as ServiceLogTailEndReason[],
    }
    const listener: ServiceLogTailListener = {
        onLine: (line) => seen.lines.push(line),
        onEnd: (reason) => seen.ended.push(reason),
    }
    return { seen, listener }
}

const refusedWith = (code: string) => (error: unknown) =>
    error instanceof ApiError && error.code === code

describe('Service log tail', () => {
    it('starts on LAN with the snapshot, then appends lines until closed', async () => {
        const controller = home()
        controller.serviceLog = { lines: ['core started'], truncated: true }
        const connection = await connected('lan', controller)
        const { seen, listener } = watching()

        const tail = await connection.tailServiceLog(
            { service: 'core', since: '2026-11-30T10:00:00Z' },
            listener
        )
        controller.appendServiceLog('device [redacted] joined')
        tail.close()
        controller.appendServiceLog('after the tail closed')

        assert.deepEqual(tail.snapshot, {
            lines: ['core started'],
            truncated: true,
        })
        assert.deepEqual(seen, {
            lines: ['device [redacted] joined'],
            ended: ['closed'],
        })
        assert.deepEqual(controller.serviceLogTailRequests, [
            { via: 'lan', service: 'core', since: '2026-11-30T10:00:00Z' },
        ])
    })

    it('ends with "LAN lost" when LAN drops, and does not move to Relay', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        const { seen, listener } = watching()
        await connection.tailServiceLog({ service: 'zigbee' }, listener)

        controller.loseLan()
        await assert.rejects(connection.getDevices())
        controller.appendServiceLog('only Relay is left')

        assert.equal(connection.getStatus().mode, 'relay')
        assert.deepEqual(seen, { lines: [], ended: ['lanLost'] })
        assert.deepEqual(controller.serviceLogTailRequests, [
            { via: 'lan', service: 'zigbee' },
        ])
        assert.deepEqual(controller.serviceLogRequests, [])
    })

    it('reports a dropped LAN socket in the status until it reopens, keeping LAN for requests', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        const seen: (string | undefined)[] = []
        connection.subscribeStatus((status) =>
            seen.push(`${status.mode}:${status.lanSocket}`)
        )

        controller.dropLanSocket()
        await connection.getDevices()
        const whileDropped = connection.getStatus()
        await assert.rejects(
            connection.tailServiceLog({ service: 'core' }, watching().listener),
            refusedWith('tail_needs_lan')
        )
        controller.reopenLanSocket()
        await connection.tailServiceLog(
            { service: 'core' },
            watching().listener
        )

        assert.equal(whileDropped.mode, 'lan')
        assert.equal(whileDropped.lanSocket, 'dropped')
        assert.equal(connection.getStatus().lanSocket, 'open')
        assert.deepEqual(seen, ['lan:open', 'lan:dropped', 'lan:open'])
        assert.deepEqual(controller.serviceLogTailRequests, [
            { via: 'lan', service: 'core' },
        ])
    })

    it('is not offered over Relay', async () => {
        const controller = home()
        const connection = await connected('relay', controller)

        await assert.rejects(
            connection.tailServiceLog({ service: 'core' }, watching().listener),
            refusedWith('tail_needs_lan')
        )
        assert.deepEqual(controller.serviceLogTailRequests, [])
    })

    it('is refused by the Controller off a Local link', async () => {
        const controller = home()
        const relay = controller.createTransport('relay', 'client-a')

        assert.throws(
            () =>
                controller.startServiceLogTail(
                    relay,
                    { service: 'core' },
                    watching().listener
                ),
            refusedWith('tail_needs_lan')
        )
        assert.deepEqual(controller.serviceLogTailRequests, [])
    })

    it('refuses a Member', async () => {
        const controller = home('member')
        const connection = await connected('lan', controller)

        await assert.rejects(
            connection.tailServiceLog({ service: 'core' }, watching().listener),
            refusedWith('owner_required')
        )
        assert.deepEqual(controller.serviceLogTailRequests, [])
    })

    it('refuses a fifth tail on the Controller', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        for (let n = 0; n < 4; n++) {
            await connection.tailServiceLog(
                { service: 'core' },
                watching().listener
            )
        }

        await assert.rejects(
            connection.tailServiceLog(
                { service: 'matter' },
                watching().listener
            ),
            refusedWith('tail_limit_reached')
        )
        assert.equal(controller.serviceLogTailRequests.length, 4)
    })
})
