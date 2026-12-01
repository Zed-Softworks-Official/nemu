import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    ControllerConnection,
    type ControllerConnectors,
} from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

function home() {
    return new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
    })
}

async function connected(
    controller: FakeController,
    connectors: Partial<ControllerConnectors> = {},
    keyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'client-a',
    })
) {
    const connection = new ControllerConnection({
        controllerId: controller.controllerId,
        reprobeIntervalMs: 60_000,
        accessClientKeyStore: keyStore,
        lanCandidates: [controller.baseUrl],
        connectors: { ...fakeControllerConnectors(controller), ...connectors },
    })
    connections.push(connection)
    await connection.start()
    return connection
}

describe('An unreachable Controller', () => {
    it('is reported with this device reaching both networks when the Controller answers on neither', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        const connection = await connected(controller)
        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'reached',
            relay: true,
        })
    })

    it('says this device is off the Home network when only the Relay answers it', async () => {
        const controller = home()
        controller.clientNetwork.homeNetwork = false
        controller.relayReachable = false
        const connection = await connected(controller)
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'unreached',
            relay: true,
        })
    })

    it('says this device has no Relay when only the Home network answers it', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.clientNetwork.relay = false
        const connection = await connected(controller)
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'reached',
            relay: false,
        })
    })

    it('says this device reaches neither network when both are down for it', async () => {
        const controller = home()
        controller.clientNetwork.homeNetwork = false
        controller.clientNetwork.relay = false
        const connection = await connected(controller)
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'unreached',
            relay: false,
        })
    })

    it('says Home-network reach is unknown when this device has no signal for it', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        controller.clientNetwork.homeNetworkSignal = false
        const connection = await connected(controller)
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'unknown',
            relay: true,
        })
    })

    it('says Home-network reach is unknown on a client that cannot check it', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        const connection = await connected(controller, {
            onHomeNetwork: undefined,
        })
        assert.deepEqual(connection.getUnreachable(), {
            homeNetwork: 'unknown',
            relay: true,
        })
    })

    it('says Home-network reach is unknown when the check fails', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        const connection = await connected(controller, {
            onHomeNetwork: () => Promise.reject(new Error('no network state')),
        })
        assert.equal(connection.getUnreachable()?.homeNetwork, 'unknown')
    })

    it('is not reported while the Relay still reaches the Controller', async () => {
        const controller = home()
        controller.clientNetwork.homeNetwork = false
        const connection = await connected(controller)
        assert.equal(connection.getStatus().mode, 'relay')
        assert.equal(connection.getUnreachable(), null)
    })

    it('is reported when a LAN connection drops and the Relay finds no Controller', async () => {
        const controller = home()
        const connection = await connected(controller)
        const seen: unknown[] = []
        connection.subscribeUnreachable((unreachable) => seen.push(unreachable))
        controller.goOffline()
        await connection.getDevices().catch(() => {})
        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(seen, [null, { homeNetwork: 'reached', relay: true }])
    })

    for (const path of ['lan', 'relay'] as const) {
        it(`clears once the Controller answers over ${path} again`, async () => {
            const controller = home()
            controller.lanReachable = false
            controller.relayReachable = false
            const connection = await connected(controller)
            assert.notEqual(connection.getUnreachable(), null)
            if (path === 'lan') controller.lanReachable = true
            else controller.relayReachable = true
            await connection.reprobe()
            assert.equal(connection.getStatus().mode, path)
            assert.equal(connection.getUnreachable(), null)
        })
    }

    it('is not reported for a client that must pair again', async () => {
        const controller = home()
        const connection = await connected(controller)
        controller.revokeAccessClient('client-a')
        await connection.reprobe()
        assert.notEqual(connection.getPairingLoss(), null)
        assert.equal(connection.getUnreachable(), null)
    })

    it('clears once this client holds no keys for the Home', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        const keyStore = fakeAccessClientKeyStore({
            [controller.controllerId]: 'client-a',
        })
        const connection = await connected(controller, {}, keyStore)
        assert.notEqual(connection.getUnreachable(), null)

        await keyStore.clear(controller.controllerId)
        await connection.reprobe()

        assert.equal(connection.getStatus().mode, 'offline')
        assert.equal(connection.getUnreachable(), null)
    })
})
