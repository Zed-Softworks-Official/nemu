import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { ApiError, NOT_CONNECTED_ERROR_CODE } from '@nemu/protocol'
import {
    ControllerConnection,
    type ControllerConnectors,
} from './connection.ts'
import { setRememberedControllerId } from './storage.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const HOME_A = `nemu_${'a'.repeat(32)}`
const HOME_B = `nemu_${'b'.repeat(32)}`

import type { ControllerTransport } from './transports/types.ts'

const connections: ControllerConnection[] = []

function connect(
    options: ConstructorParameters<typeof ControllerConnection>[0]
): ControllerConnection {
    const connection = new ControllerConnection({
        reprobeIntervalMs: 60_000,
        ...options,
    })
    connections.push(connection)
    return connection
}

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

describe('ControllerConnection for a selected Home', () => {
    it('reaches an authorized LAN session with that Home credential', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            baseUrl: 'https://a.lan.nemu.sh:6368',
            acceptedAccessClients: ['client-a'],
            devices: [
                {
                    id: 'lamp',
                    name: 'Lamp',
                    type: 'light',
                    online: true,
                    state: undefined,
                },
            ],
        })
        const accessClientKeyStore = fakeAccessClientKeyStore({
            [HOME_A]: 'client-a',
            [HOME_B]: 'client-b',
        })
        const connection = connect({
            controllerId: HOME_A,
            accessClientKeyStore,
            lanCandidates: [home.baseUrl],
            connectors: fakeControllerConnectors(home),
        })

        await connection.start()

        assert.equal(connection.getStatus().mode, 'lan')
        assert.equal(connection.getStatus().controllerId, HOME_A)
        const devices = await connection.getDevices()
        assert.deepEqual(
            devices.map((device) => device.id),
            ['lamp']
        )
        // Home A's keys, never Home B's.
        assert.deepEqual(home.presentedAccessClientIds.at(-1), 'client-a')
    })

    it('does not attach to a LAN Controller from another Home', async () => {
        const selected = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
            acceptedAccessClients: ['client-a'],
        })
        const neighbour = new FakeController({
            controllerId: HOME_B,
            baseUrl: 'http://nemu.local:6368',
        })
        const connection = connect({
            controllerId: HOME_A,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME_A]: 'client-a',
            }),
            lanCandidates: ['http://nemu.local:6368'],
            connectors: fakeControllerConnectors(selected, neighbour),
        })

        await connection.start()

        assert.equal(connection.getStatus().mode, 'relay')
        assert.equal(connection.getStatus().controllerId, HOME_A)
        assert.equal(neighbour.connectedTransports().length, 0)
        assert.deepEqual(neighbour.presentedAccessClientIds, [])
    })

    it('falls back to Relay with the selected Home credential', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
            acceptedAccessClients: ['client-a'],
        })
        const connection = connect({
            controllerId: HOME_A,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME_A]: 'client-a',
            }),
            connectors: fakeControllerConnectors(home),
        })

        await connection.start()

        assert.equal(connection.getStatus().mode, 'relay')
        const [relay] = home.connectedTransports()
        assert.equal(relay?.accessClientId, 'client-a')
        assert.deepEqual(await connection.getDevices(), [])
    })

    it('stays offline without a credential when LAN is unreachable', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
        })
        const connection = connect({
            controllerId: HOME_A,
            accessClientKeyStore: fakeAccessClientKeyStore(),
            connectors: fakeControllerConnectors(home),
        })

        await connection.start()

        assert.equal(connection.getStatus().mode, 'offline')
        assert.equal(home.connectedTransports().length, 0)
    })

    it('reports a Command sent while offline as not sent', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
        })
        const connection = connect({
            controllerId: HOME_A,
            accessClientKeyStore: fakeAccessClientKeyStore(),
            connectors: fakeControllerConnectors(home),
        })
        await connection.start()

        await assert.rejects(
            connection.sendCommand({ deviceId: 'lamp', payload: {} }),
            (err) =>
                err instanceof ApiError && err.code === NOT_CONNECTED_ERROR_CODE
        )
        assert.equal(home.commands.length, 0)
    })

    it('waits for relayAllowed before using Relay', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
            acceptedAccessClients: ['client-a'],
        })
        let allowed = false
        const connection = connect({
            controllerId: HOME_A,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME_A]: 'client-a',
            }),
            relayAllowed: () => allowed,
            connectors: fakeControllerConnectors(home),
        })

        await connection.start()
        assert.equal(connection.getStatus().mode, 'offline')

        allowed = true
        await connection.reprobe()
        assert.equal(connection.getStatus().mode, 'relay')
    })

    function lanSession(home: FakeController, reprobeIntervalMs?: number) {
        const connection = connect({
            controllerId: home.controllerId,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [home.controllerId]: 'client-a',
            }),
            lanCandidates: [home.baseUrl],
            connectors: fakeControllerConnectors(home),
            reprobeIntervalMs,
        })
        return connection
    }

    it('keeps the connection when the Controller refuses a Command', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            acceptedAccessClients: ['client-a'],
        })
        home.commandResult = () => {
            throw new ApiError('unavailable', 'device is unavailable', 409)
        }
        const connection = lanSession(home)
        await connection.start()

        await assert.rejects(
            connection.sendCommand({ deviceId: 'lamp', payload: {} })
        )

        assert.equal(connection.getStatus().mode, 'lan')
    })

    it('drops LAN when a Command fails to reach the Controller', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            acceptedAccessClients: ['client-a'],
        })
        home.commandResult = () => {
            throw new ApiError('network_error', 'Network Error')
        }
        const connection = lanSession(home)
        await connection.start()

        await assert.rejects(
            connection.sendCommand({ deviceId: 'lamp', payload: {} })
        )

        assert.equal(connection.getStatus().mode, 'relay')
    })

    it('stays offline on the LAN once it must pair again', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
            acceptedAccessClients: ['client-a'],
        })
        const connection = lanSession(home, 5)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'relay')

        // The Controller revoked this Access Client; the LAN upgrade check
        // sees it, and later upgrades must not attach without keys.
        home.lanReachable = true
        home.revokeAccessClient('client-a')
        await new Promise((resolve) => setTimeout(resolve, 30))

        assert.equal(connection.getStatus().mode, 'offline')
        assert.equal(
            connection.getPairingLoss()?.reason,
            'tombstoned_access_client'
        )
        assert.equal(home.presentedAccessClientIds.includes(null), false)
    })

    it('notices Relay coming back while offline', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
            relayReachable: false,
            acceptedAccessClients: ['client-a'],
        })
        const connection = lanSession(home, 5)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'offline')

        home.relayReachable = true
        await new Promise((resolve) => setTimeout(resolve, 30))

        assert.equal(connection.getStatus().mode, 'relay')
    })

    it('leaves nothing running when stopped during the first probe', async () => {
        const home = new FakeController({
            controllerId: HOME_A,
            acceptedAccessClients: ['client-a'],
        })
        const connection = lanSession(home, 5)

        const starting = connection.start()
        connection.stop()
        await starting

        assert.equal(home.connectedTransports().length, 0)
    })
})

describe('ControllerConnection for the remembered Home', () => {
    beforeEach(() => {
        const items = new Map<string, string>()
        Object.defineProperty(globalThis, 'window', {
            value: {},
            configurable: true,
        })
        Object.defineProperty(globalThis, 'localStorage', {
            value: {
                getItem: (key: string) => items.get(key) ?? null,
                setItem: (key: string, value: string) => items.set(key, value),
                removeItem: (key: string) => items.delete(key),
            },
            configurable: true,
        })
        setRememberedControllerId(HOME_A)
    })
    afterEach(() => {
        Reflect.deleteProperty(globalThis, 'window')
        Reflect.deleteProperty(globalThis, 'localStorage')
    })

    function awayFromHome(neighbourIdentifies: boolean) {
        const remembered = new FakeController({
            controllerId: HOME_A,
            lanReachable: false,
            acceptedAccessClients: ['client-a'],
        })
        const neighbour = new FakeController({
            controllerId: HOME_B,
            baseUrl: 'http://nemu.local:6368',
        })
        const keyStore = fakeAccessClientKeyStore({ [HOME_A]: 'client-a' })
        const fake = fakeControllerConnectors(remembered, neighbour)
        const connection = connect({
            accessClientKeyStore: keyStore,
            lanCandidates: [neighbour.baseUrl],
            connectors: {
                ...fake,
                identify: neighbourIdentifies
                    ? fake.identify
                    : async () => {
                          throw new ApiError('not_found', 'Not Found', 404)
                      },
            },
        })
        return { connection, neighbour, keyStore }
    }

    it('keeps Relay to its own Home when a Controller does not say which Home it is', async () => {
        const { connection, neighbour, keyStore } = awayFromHome(false)

        await connection.start()

        assert.equal(connection.getStatus().mode, 'relay')
        assert.equal(connection.getStatus().controllerId, HOME_A)
        assert.deepEqual(neighbour.connectedTransports(), [])
        assert.deepEqual(neighbour.presentedAccessClientIds, [])
        assert.ok(await keyStore.load(HOME_A), 'Home A keeps its keys')
    })

    it('keeps its keys for its own Home when another Home answers on this network', async () => {
        const { connection, neighbour, keyStore } = awayFromHome(true)

        await connection.start()
        assert.equal(connection.getStatus().controllerId, HOME_B)
        await connection.getDevices().catch(() => {})

        assert.ok(!neighbour.presentedAccessClientIds.includes('client-a'))
        assert.ok(await keyStore.load(HOME_A), 'Home A keeps its keys')
    })
})

const reprobeIntervalMs = 1_000

function mockReprobeTimer(): void {
    beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }))
    afterEach(() => mock.timers.reset())
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve))
    }
}

async function tick(times = 1): Promise<void> {
    for (let i = 0; i < times; i++) {
        mock.timers.tick(reprobeIntervalMs)
        await settle()
    }
}

type Held = { wait: Promise<void>; release: () => void }

function held(): Held {
    let release = () => {}
    const wait = new Promise<void>((resolve) => {
        release = resolve
    })
    return { wait, release }
}

/** Connectors whose steps a test can hold, over one fake Controller. */
function slowSession(home: FakeController) {
    const fake = fakeControllerConnectors(home)
    const steps: {
        discoveries: number
        lanTransports: number
        identify: Held | null
        connect: Held | null
        command: Held | null
    } = {
        discoveries: 0,
        lanTransports: 0,
        identify: null,
        connect: null,
        command: null,
    }
    const slow = <T extends ControllerTransport>(transport: T): T => {
        const connect = transport.connect.bind(transport)
        const sendCommand = transport.sendCommand.bind(transport)
        transport.connect = async () => {
            await steps.connect?.wait
            await connect()
        }
        transport.sendCommand = async (command) => {
            await steps.command?.wait
            return await sendCommand(command)
        }
        return transport
    }
    const connectors: ControllerConnectors = {
        async discover(candidates, remembered) {
            steps.discoveries++
            return await fake.discover(candidates, remembered)
        },
        async identify(baseUrl) {
            await steps.identify?.wait
            return await fake.identify(baseUrl)
        },
        createLanTransport: (options) => {
            steps.lanTransports++
            return slow(fake.createLanTransport(options))
        },
        createRelayTransport: (options) => {
            const relay = fake.createRelayTransport(options)
            return relay && slow(relay)
        },
        probeLanUpdateStatus: fake.probeLanUpdateStatus,
    }
    const connection = connect({
        controllerId: home.controllerId,
        accessClientKeyStore: fakeAccessClientKeyStore({
            [home.controllerId]: 'client-a',
        }),
        lanCandidates: [home.baseUrl],
        connectors,
        reprobeIntervalMs,
    })
    return { connection, steps }
}

function relayHome(): FakeController {
    return new FakeController({
        controllerId: HOME_A,
        lanReachable: false,
        acceptedAccessClients: ['client-a'],
    })
}

describe('Stopping a ControllerConnection', () => {
    mockReprobeTimer()

    it('attaches no LAN transport when stopped during a slow LAN re-check identify', async () => {
        const home = relayHome()
        const { connection, steps } = slowSession(home)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'relay')

        home.lanReachable = true
        const identify = held()
        steps.identify = identify
        await tick()
        connection.stop()
        identify.release()
        await settle()

        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(home.connectedTransports(), [])
    })

    it('disconnects a LAN transport that connects after a stop', async () => {
        const home = relayHome()
        const { connection, steps } = slowSession(home)
        await connection.start()

        home.lanReachable = true
        const lanConnect = held()
        steps.connect = lanConnect
        await tick()
        connection.stop()
        lanConnect.release()
        await settle()

        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(home.connectedTransports(), [])
    })

    it('does not fall back to Relay after a stop', async () => {
        const home = relayHome()
        home.relayReachable = false
        const { connection, steps } = slowSession(home)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'offline')

        home.relayReachable = true
        const relayConnect = held()
        steps.connect = relayConnect
        await tick()
        connection.stop()
        relayConnect.release()
        await settle()

        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(home.connectedTransports(), [])
    })

    it('attaches nothing when re-probed after a stop', async () => {
        const home = relayHome()
        const { connection } = slowSession(home)
        await connection.start()
        connection.stop()

        await connection.reprobe()
        await tick()

        assert.equal(connection.getStatus().mode, 'offline')
        assert.deepEqual(home.connectedTransports(), [])
    })

    it('runs one re-probe loop after a stop and start during a slow first probe', async () => {
        const home = relayHome()
        const { connection, steps } = slowSession(home)
        home.lanReachable = true
        const identify = held()
        steps.identify = identify

        const first = connection.start()
        await settle()
        connection.stop()
        home.lanReachable = false
        const second = connection.start()
        identify.release()
        await Promise.all([first, second])
        assert.equal(connection.getStatus().mode, 'relay')
        assert.equal(home.connectedTransports().length, 1)

        const before = steps.discoveries
        await tick()
        assert.equal(steps.discoveries - before, 1)

        connection.stop()
        const stopped = steps.discoveries
        await tick(3)
        assert.equal(steps.discoveries, stopped)
    })
})

describe('Falling back from LAN while another attempt runs', () => {
    mockReprobeTimer()

    async function lanDropsCommand() {
        const home = new FakeController({
            controllerId: HOME_A,
            acceptedAccessClients: ['client-a'],
        })
        const { connection, steps } = slowSession(home)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'lan')

        const accept = home.commandResult
        home.commandResult = () => {
            throw new ApiError('network_error', 'Network Error')
        }
        const relayConnect = held()
        steps.connect = relayConnect
        const sending = connection
            .sendCommand({ deviceId: 'lamp', payload: {} })
            .catch(() => {})
        await settle()
        home.commandResult = accept
        steps.connect = null
        return { home, connection, relayConnect, sending }
    }

    it('does not report LAN while it falls back to Relay', async () => {
        const { connection, relayConnect, sending } = await lanDropsCommand()

        assert.notEqual(connection.getStatus().mode, 'lan')

        relayConnect.release()
        await sending
        assert.equal(connection.getStatus().mode, 'relay')
    })

    it('keeps the LAN a later re-probe attached when the earlier Relay fallback connects', async () => {
        const { home, connection, relayConnect, sending } =
            await lanDropsCommand()

        await connection.reprobe()
        assert.equal(connection.getStatus().mode, 'lan')
        relayConnect.release()
        await sending
        await settle()

        assert.equal(connection.getStatus().mode, 'lan')
        assert.deepEqual(
            home.connectedTransports().map((transport) => transport.mode),
            ['lan']
        )
    })
})

describe('A LAN upgrade the Controller refuses', () => {
    mockReprobeTimer()

    const refusals = {
        "refuses this client's Local session": (home: FakeController) => {
            home.lanSessionRefused = true
        },
        'fails its Device check': (home: FakeController) => {
            home.devicesAvailable = false
        },
    }

    async function overRelay(refuse: (home: FakeController) => void) {
        const home = relayHome()
        const { connection, steps } = slowSession(home)
        await connection.start()
        assert.equal(connection.getStatus().mode, 'relay')
        const modes: string[] = []
        connection.subscribeStatus((status) => modes.push(status.mode))
        home.lanReachable = true
        refuse(home)
        return { home, connection, steps, modes }
    }

    for (const [refusal, refuse] of Object.entries(refusals)) {
        it(`keeps the Relay transport when the Controller ${refusal}`, async () => {
            const { home, connection } = await overRelay(refuse)
            const [relay] = home.connectedTransports()

            await tick()

            assert.equal(connection.getStatus().mode, 'relay')
            assert.deepEqual(home.connectedTransports(), [relay])
        })

        it(`never reports LAN when the Controller ${refusal}`, async () => {
            const { connection, modes } = await overRelay(refuse)

            await tick(3)

            assert.equal(modes.includes('lan'), false)
            assert.equal(connection.getStatus().mode, 'relay')
        })
    }

    it('finishes a Relay request in flight across the refused upgrade', async () => {
        const { home, connection, steps } = await overRelay(
            refusals['fails its Device check']
        )
        const [relay] = home.connectedTransports()
        const command = held()
        steps.command = command
        const sending = connection.sendCommand({
            deviceId: 'lamp',
            payload: {},
        })

        await tick()
        command.release()

        assert.equal((await sending).ok, true)
        assert.deepEqual(home.connectedTransports(), [relay])
    })

    it('backs off after repeated LAN refusals', async () => {
        const { steps } = await overRelay(
            refusals["refuses this client's Local session"]
        )

        await tick(10)

        assert.equal(steps.lanTransports, 3)
    })

    it('upgrades on the next tick after arriving home', async () => {
        const home = relayHome()
        const { connection } = slowSession(home)
        await connection.start()
        await tick(10)

        home.lanReachable = true
        await tick()

        assert.equal(connection.getStatus().mode, 'lan')
    })

    it('upgrades to LAN once the Controller accepts again', async () => {
        const { home, connection } = await overRelay(
            refusals["refuses this client's Local session"]
        )
        await tick(10)

        home.lanSessionRefused = false
        await tick(40)

        assert.equal(connection.getStatus().mode, 'lan')
    })

    it('upgrades an offline client on the next tick once LAN accepts again', async () => {
        const home = relayHome()
        home.relayReachable = false
        const { connection } = slowSession(home)
        await connection.start()
        home.lanReachable = true
        home.devicesAvailable = false
        await tick(5)
        assert.equal(connection.getStatus().mode, 'offline')

        home.devicesAvailable = true
        await tick()

        assert.equal(connection.getStatus().mode, 'lan')
    })
})

describe('Leaving a Home and Access Client revocation', () => {
    for (const mode of ['lan', 'relay'] as const) {
        function session(home: FakeController) {
            return connect({
                controllerId: home.controllerId,
                accessClientKeyStore: fakeAccessClientKeyStore({
                    [home.controllerId]: 'phone',
                }),
                lanCandidates: [home.baseUrl],
                connectors: fakeControllerConnectors(home),
            })
        }

        function home(): FakeController {
            return new FakeController({
                controllerId: HOME_A,
                lanReachable: mode === 'lan',
                // This Membership's phone and browser, and another Member.
                acceptedAccessClients: ['phone', 'browser'],
                otherMembershipAccessClients: ['someone-else'],
            })
        }

        it(`revokes only this Access Client over ${mode}`, async () => {
            const controller = home()
            const connection = session(controller)
            await connection.start()
            assert.equal(connection.getStatus().mode, mode)

            await connection.revokeCurrentAccessClient()

            assert.equal(controller.accepts('phone'), false)
            assert.equal(controller.accepts('browser'), true)
            assert.equal(controller.accepts('someone-else'), true)
        })

        it(`leaves the Home and revokes every Access Client of the Membership over ${mode}`, async () => {
            const controller = home()
            const connection = session(controller)
            await connection.start()

            await connection.leaveHome()

            assert.equal(controller.accepts('phone'), false)
            assert.equal(controller.accepts('browser'), false)
            assert.equal(controller.accepts('someone-else'), true)
            assert.deepEqual(controller.leftVia, [mode])
        })

        it(`surfaces last_owner over ${mode}`, async () => {
            const controller = home()
            controller.lastOwner = true
            const connection = session(controller)
            await connection.start()

            await assert.rejects(connection.leaveHome(), {
                code: 'last_owner',
            })
            assert.equal(controller.accepts('phone'), true)
        })
    }
})

describe('Access Client approvals', () => {
    const request = {
        approvalId: 'apr_1',
        membershipId: 'mem_1',
        email: 'sam@example.com',
        label: 'Sam’s new phone',
        createdAt: '2026-11-29T10:00:00Z',
        expiresAt: '2026-11-29T10:05:00Z',
        state: 'pending' as const,
    }

    function approver(mode: 'lan' | 'relay') {
        const home = new FakeController({
            controllerId: HOME_A,
            lanReachable: mode === 'lan',
            acceptedAccessClients: ['phone'],
        })
        const connection = connect({
            controllerId: home.controllerId,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME_A]: 'phone',
            }),
            lanCandidates: [home.baseUrl],
            connectors: fakeControllerConnectors(home),
        })
        return { home, connection }
    }

    for (const mode of ['lan', 'relay'] as const) {
        it(`lists, approves and denies requests over ${mode}`, async () => {
            const { home, connection } = approver(mode)
            await connection.start()
            assert.equal(connection.getStatus().mode, mode)
            home.requestApproval(request)
            home.requestApproval({ ...request, approvalId: 'apr_2' })

            assert.deepEqual(
                (await connection.listAccessClientApprovals()).map(
                    (a) => a.approvalId
                ),
                ['apr_1', 'apr_2']
            )
            const approved = await connection.decideAccessClientApproval(
                'apr_1',
                'approve'
            )
            assert.equal(approved.state, 'approved')
            await connection.decideAccessClientApproval('apr_2', 'deny')

            assert.deepEqual(await connection.listAccessClientApprovals(), [])
            assert.deepEqual(home.approvalDecisions, [
                { approvalId: 'apr_1', decision: 'approve', via: mode },
                { approvalId: 'apr_2', decision: 'deny', via: mode },
            ])
            await assert.rejects(
                connection.decideAccessClientApproval('apr_1', 'deny'),
                { code: 'approval_not_pending' }
            )
        })
    }

    it('announces new and decided requests from the LAN live events', async () => {
        const { home, connection } = approver('lan')
        const seen: string[] = []
        connection.subscribeAccessClientApprovals((approval) =>
            seen.push(`${approval.approvalId}:${approval.state}`)
        )
        await connection.start()

        home.emit({ type: 'deviceLeft', deviceId: 'lamp' })
        home.requestApproval(request)
        await connection.decideAccessClientApproval('apr_1', 'approve')

        assert.deepEqual(seen, ['apr_1:pending', 'apr_1:approved'])
    })

    it('stops announcing once unsubscribed', async () => {
        const { home, connection } = approver('lan')
        const seen: string[] = []
        const unsubscribe = connection.subscribeAccessClientApprovals(
            (approval) => seen.push(approval.approvalId)
        )
        await connection.start()
        unsubscribe()
        home.requestApproval(request)
        assert.deepEqual(seen, [])
    })
})
