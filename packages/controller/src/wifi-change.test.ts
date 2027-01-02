import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    ApiError,
    type ControllerNetwork,
    controllerNetworkErrorCode,
} from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'
import {
    controllerNetworkRefusalCopy,
    followWifiChange,
    withEndedChange,
} from './wifi-change.ts'

const HOME = 'home-a'
const HEARTH = { ssid: 'Hearth', password: 'warm-embers' }
const stops: (() => void)[] = []

afterEach(() => {
    for (const stop of stops.splice(0)) stop()
})

async function connected(
    via: 'lan' | 'relay' = 'lan',
    role: 'owner' | 'member' = 'owner'
) {
    const controller = new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        lanReachable: via === 'lan',
        role,
    })
    controller.useNemuOsNetwork()
    const connection = new ControllerConnection({
        controllerId: HOME,
        reprobeIntervalMs: 5,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        connectors: fakeControllerConnectors(controller),
    })
    stops.push(() => connection.stop())
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return { controller, connection }
}

type Followed = Pick<
    ControllerConnection,
    'getControllerNetwork' | 'confirmControllerWifi' | 'getStatus' | 'reprobe'
>

function follow(connection: Followed, confirms = true) {
    const seen: ControllerNetwork[] = []
    const stop = new AbortController()
    stops.push(() => stop.abort())
    let silences = 0
    const ended = followWifiChange({
        connection,
        confirms,
        onNetwork: (network) => seen.push(network),
        onSilence: () => {
            silences += 1
        },
        signal: stop.signal,
        pollMs: 1,
        answerLimitMs: 20,
        lookAgainMs: 5,
    })
    return { seen, ended, silences: () => silences }
}

async function until(condition: () => boolean) {
    const deadline = Date.now() + 1_000
    while (!condition()) {
        if (Date.now() > deadline) assert.fail('It never happened')
        await new Promise((resolve) => setTimeout(resolve, 1))
    }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

const refusedWith = (code: string) => (error: unknown) =>
    error instanceof ApiError && error.code === code

function available(network: ControllerNetwork | undefined) {
    assert.ok(network?.available)
    return network
}

describe('Following a join of Controller Wi-Fi', () => {
    it('keeps the network once the Controller joined and answers', async () => {
        const { controller, connection } = await connected()
        await connection.joinControllerWifi(HEARTH)
        const { seen, ended } = follow(connection)
        await until(() => seen.length > 1)
        assert.deepEqual(controller.wifiConfirmations, [])

        controller.finishWifiJoin()
        await ended

        assert.equal(controller.wifiConfirmations.length, 1)
        const network = available(seen.at(-1))
        assert.equal(network.lastChange?.outcome, 'joined')
        assert.deepEqual(network.savedWifi, { ssid: 'Hearth', canForget: true })
    })

    it('never confirms without an answer since the join', async () => {
        const { controller, connection } = await connected()
        await connection.joinControllerWifi(HEARTH)
        controller.finishWifiJoin()
        let confirmed = 0
        const { silences } = follow({
            getControllerNetwork: () => new Promise(() => {}),
            confirmControllerWifi: async (id) => {
                confirmed += 1
                return await connection.confirmControllerWifi(id)
            },
            getStatus: () => ({ mode: 'lan' }),
            reprobe: async () => {},
        })
        await until(() => silences() > 1)
        assert.equal(confirmed, 0)
    })

    it('looks for the Controller again when it stops answering', async () => {
        const { controller, connection } = await connected()
        await connection.joinControllerWifi(HEARTH)
        controller.finishWifiJoin()
        let moved = false
        const { ended, silences } = follow({
            getControllerNetwork: () =>
                moved
                    ? connection.getControllerNetwork()
                    : new Promise(() => {}),
            confirmControllerWifi: (id) => connection.confirmControllerWifi(id),
            getStatus: () => ({ mode: 'lan' }),
            reprobe: async () => {
                moved = true
            },
        })
        await ended
        assert.ok(silences() > 0)
        assert.equal(controller.wifiConfirmations.length, 1)
    })

    it('does not confirm over the Relay', async () => {
        const { controller, connection } = await connected('relay')
        controller.startWifiChange(HEARTH)
        controller.finishWifiJoin()
        const { seen, ended } = follow(connection)
        await until(() => seen.length > 2)
        assert.deepEqual(controller.wifiConfirmations, [])

        controller.rollBackWifi('notConfirmed')
        await ended
        assert.deepEqual(available(seen.at(-1)).lastChange, {
            id: 'wifi-change-1',
            ssid: 'Hearth',
            outcome: 'rolledBack',
            reason: 'notConfirmed',
        })
    })

    it('does not confirm for a Member', async () => {
        const { controller, connection } = await connected('lan', 'member')
        controller.startWifiChange(HEARTH)
        controller.finishWifiJoin()
        const { seen } = follow(connection, false)
        await until(() => seen.length > 2)
        assert.deepEqual(controller.wifiConfirmations, [])
    })

    it('ends with the reason when the password is wrong', async () => {
        const { controller, connection } = await connected()
        await connection.joinControllerWifi({ ...HEARTH, password: 'not-this' })
        const { seen, ended } = follow(connection)
        controller.finishWifiJoin()
        await ended
        const { lastChange } = available(seen.at(-1))
        assert.ok(lastChange?.outcome === 'rolledBack')
        assert.equal(lastChange.reason, 'wrongPassword')
    })

    it('stops reading when its screen closes', async () => {
        const { controller } = await connected()
        controller.startWifiChange(HEARTH)
        let reads = 0
        const stop = new AbortController()
        const ended = followWifiChange({
            connection: {
                getControllerNetwork: async () => {
                    reads += 1
                    return controller.controllerNetwork
                },
                confirmControllerWifi: async () => controller.controllerNetwork,
                getStatus: () => ({ mode: 'lan' }),
                reprobe: async () => {},
            },
            confirms: true,
            onNetwork: () => stop.abort(),
            onSilence: () => {},
            signal: stop.signal,
            pollMs: 1,
        })
        await ended
        await settle()
        assert.equal(reads, 1)
    })
})

describe('A change that is gone without a result', () => {
    const watched = {
        id: 'change-1',
        ssid: 'Hearth',
        step: 'joining' as const,
        secondsLeft: 30,
    }
    const network = {
        available: true as const,
        connections: [],
        savedWifi: null,
        change: null,
        lastChange: null,
    }

    it('went back', () => {
        assert.deepEqual(
            available(withEndedChange(watched, network)).lastChange,
            {
                id: 'change-1',
                ssid: 'Hearth',
                outcome: 'rolledBack',
                reason: 'unknown',
            }
        )
    })

    it('was kept when its network is saved', () => {
        const saved = {
            ...network,
            savedWifi: { ssid: 'Hearth', canForget: true },
        }
        assert.equal(withEndedChange(watched, saved), saved)
    })
})

describe('Changing Controller Wi-Fi', () => {
    it('lists the networks in reach without a password in sight', async () => {
        const { connection } = await connected()
        assert.deepEqual(await connection.listControllerWifiNetworks(), [
            { ssid: 'Hearth', signal: 82, needsPassword: true },
            { ssid: 'Porch guest', signal: 41, needsPassword: false },
        ])
    })

    it('forgets the network, but never the only connection', async () => {
        const { controller, connection } = await connected()
        controller.startWifiChange(HEARTH)
        controller.finishWifiJoin()
        await connection.confirmControllerWifi('wifi-change-1')
        controller.unplugEthernet()
        await assert.rejects(
            connection.forgetControllerWifi(),
            refusedWith(controllerNetworkErrorCode.onlyConnection)
        )

        controller.useNemuOsNetwork()
        controller.startWifiChange(HEARTH)
        controller.finishWifiJoin()
        controller.keepWifi('wifi-change-2')
        const network = available(await connection.forgetControllerWifi())
        assert.equal(network.savedWifi, null)
    })

    it('waits for the Device that is being added', async () => {
        const { controller, connection } = await connected()
        controller.deviceBeingAdded = true
        await assert.rejects(
            connection.joinControllerWifi(HEARTH),
            refusedWith(controllerNetworkErrorCode.deviceBeingAdded)
        )
    })

    it('is read but not changed by a Member', async () => {
        const { connection } = await connected('lan', 'member')
        assert.equal((await connection.getControllerNetwork()).available, true)
        for (const change of [
            connection.listControllerWifiNetworks(),
            connection.joinControllerWifi(HEARTH),
            connection.confirmControllerWifi('wifi-change-1'),
            connection.forgetControllerWifi(),
        ]) {
            await assert.rejects(
                change,
                refusedWith(controllerNetworkErrorCode.ownerRequired)
            )
        }
    })

    it('is read but not changed over the Relay', async () => {
        const { connection } = await connected('relay')
        assert.equal((await connection.getControllerNetwork()).available, true)
        for (const change of [
            connection.listControllerWifiNetworks(),
            connection.joinControllerWifi(HEARTH),
            connection.confirmControllerWifi('wifi-change-1'),
            connection.forgetControllerWifi(),
        ]) {
            await assert.rejects(change)
        }
    })

    it('says why it was refused in words of its own', () => {
        for (const code of Object.values(controllerNetworkErrorCode)) {
            const text = controllerNetworkRefusalCopy(
                new ApiError(code, 'raw server text')
            )
            assert.ok(text && !text.includes('raw server text'), code)
        }
    })
})
