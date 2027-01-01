import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError, type ServiceReport } from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    offersServiceRestart,
    RESTART_RESTARTER_COMMAND,
    serviceRestartConfirmation,
    serviceRestartNote,
    serviceRestartRefusal,
} from './service-restart.ts'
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
        connectors: fakeControllerConnectors(home),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

function home(role: 'owner' | 'member' = 'owner') {
    const controller = new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
        role,
    })
    controller.takeServiceDown('zigbee')
    return controller
}

const refusedWith = (code: string) => (error: unknown) =>
    error instanceof ApiError && error.code === code

async function zigbee(connection: ControllerConnection) {
    const { services } = await connection.getSystemStatus()
    const report = services.find(({ service }) => service === 'zigbee')
    assert.ok(report)
    return report
}

for (const via of ['lan', 'relay'] as const) {
    describe(`Restarting a service over ${via}`, () => {
        it('starts it for an Owner, and the System status follows it', async () => {
            const controller = home()
            const connection = await connected(via, controller)
            assert.equal((await zigbee(connection)).restartable, true)

            assert.deepEqual(await connection.restartService('zigbee'), {
                started: true,
            })

            assert.deepEqual(controller.serviceRestarts, [
                { via, service: 'zigbee' },
            ])
            const running = await zigbee(connection)
            assert.equal(running.latestRestart?.outcome, 'running')
            assert.equal(running.latestRestart?.trigger, 'owner')

            controller.finishServiceRestart('zigbee', 'worked')
            const up = await zigbee(connection)
            assert.equal(up.status, 'up')
            assert.equal(up.restartable, false)
            assert.equal(up.latestRestart?.outcome, 'worked')
        })

        it('is refused for a Member, a service that is up, and one nobody restarts', async () => {
            const member = await connected(via, home('member'))
            await assert.rejects(
                member.restartService('zigbee'),
                refusedWith('owner_required')
            )

            const owner = await connected(via, home())
            await assert.rejects(
                owner.restartService('matter'),
                refusedWith('service_not_down')
            )
            await assert.rejects(
                owner.restartService('core'),
                refusedWith('service_not_restartable')
            )
        })

        it('stays connected when the Controller refuses', async () => {
            const controller = home()
            controller.serviceRestartRefusal = 'restarter_unavailable'
            const connection = await connected(via, controller)

            await assert.rejects(
                connection.restartService('zigbee'),
                refusedWith('restarter_unavailable')
            )

            assert.equal(connection.getStatus().mode, via)
            assert.deepEqual(controller.serviceRestarts, [])
        })
    })
}

const startedAt = '2026-12-29T12:00:00Z'
const now = Date.parse('2026-12-29T12:05:00Z')

function report(changes: Partial<ServiceReport> = {}): ServiceReport {
    return {
        service: 'zigbee',
        status: 'down',
        level: 'critical',
        since: '2026-12-29T11:00:00Z',
        restartable: true,
        latestRestart: null,
        gaveUp: false,
        ...changes,
    }
}

function restarted(
    outcome: 'running' | 'worked' | 'failed',
    trigger: 'owner' | 'automatic' = 'owner'
): NonNullable<ServiceReport['latestRestart']> {
    return { trigger, startedAt, outcome }
}

describe('Offering a restart', () => {
    it('is only for an Owner, on a live reading of a service that can restart', () => {
        const live = { isOwner: true, stale: false }
        assert.equal(offersServiceRestart(report(), live), true)
        assert.equal(
            offersServiceRestart(report(), { ...live, isOwner: false }),
            false
        )
        assert.equal(
            offersServiceRestart(report(), { ...live, stale: true }),
            false
        )
        assert.equal(
            offersServiceRestart(report({ restartable: false }), live),
            false
        )
    })

    it('waits for a running restart, and comes back when it failed', () => {
        const live = { isOwner: true, stale: false }
        const offered = (outcome: 'running' | 'failed') =>
            offersServiceRestart(
                report({ latestRestart: restarted(outcome) }),
                live
            )
        assert.equal(offered('running'), false)
        assert.equal(offered('failed'), true)
    })
})

describe('Confirming a restart', () => {
    it('names what stays unavailable for each service', () => {
        assert.deepEqual(serviceRestartConfirmation('zigbee'), {
            title: 'Restart Zigbee?',
            body: 'Zigbee Devices stay unavailable until it’s back.',
            action: 'Restart',
            busy: 'Restarting…',
        })
        const bodies = [
            'mqttBroker',
            'valkey',
            'zigbee',
            'matter',
            'updater',
            'logReader',
            'archiver',
        ].map((service) => serviceRestartConfirmation(service).body)
        assert.equal(new Set(bodies).size, bodies.length)
    })

    it('still asks about a service this app does not know', () => {
        assert.deepEqual(serviceRestartConfirmation('someNewThing'), {
            title: 'Restart Some new thing?',
            body: 'It stays unavailable until it’s back.',
            action: 'Restart',
            busy: 'Restarting…',
        })
    })
})

describe('Describing the latest restart', () => {
    it('says nothing about a service that was never restarted', () => {
        assert.equal(serviceRestartNote(report(), now), null)
    })

    it('says who asked, when, and how it went', () => {
        const noteOf = (latestRestart: ServiceReport['latestRestart']) =>
            serviceRestartNote(report({ latestRestart }), now)
        assert.deepEqual(noteOf(restarted('running')), {
            kind: 'running',
            text: 'Restarting…',
            detail: 'By an Owner, 5 min ago',
            unsolved: false,
        })
        assert.deepEqual(noteOf(restarted('worked', 'automatic')), {
            kind: 'worked',
            text: 'Restart worked',
            detail: 'Automatic, 5 min ago',
            unsolved: false,
        })
        assert.deepEqual(noteOf(restarted('failed')), {
            kind: 'failed',
            text: 'Restart didn’t help',
            detail: 'By an Owner, 5 min ago',
            unsolved: true,
        })
    })

    it('says when automatic restarts stopped, until a new one runs', () => {
        const noteOf = (outcome: 'running' | 'failed') =>
            serviceRestartNote(
                report({
                    latestRestart: restarted(outcome, 'automatic'),
                    gaveUp: true,
                }),
                now
            )
        assert.deepEqual(noteOf('failed'), {
            kind: 'gaveUp',
            text: 'Automatic restarts stopped after 3 tries',
            detail: 'Automatic, 5 min ago',
            unsolved: true,
        })
        assert.equal(noteOf('running')?.kind, 'running')
    })

    it('is settled once the service is up, however the restart went', () => {
        const note = serviceRestartNote(
            report({ latestRestart: restarted('failed'), status: 'up' }),
            now
        )
        assert.equal(note?.unsolved, false)
    })

    it('does not count a clock that runs ahead', () => {
        const note = serviceRestartNote(
            report({ latestRestart: restarted('running') }),
            Date.parse(startedAt) - 30_000
        )
        assert.equal(note?.detail, 'By an Owner, less than a minute ago')
    })
})

describe('Explaining a refused restart', () => {
    it('gives the host command when the Restarter does not answer', () => {
        assert.deepEqual(
            serviceRestartRefusal(
                new ApiError('restarter_unavailable', 'The Restarter is gone')
            ),
            {
                message:
                    'The Restarter isn’t available. Restart it on the Controller, then try again.',
                command: RESTART_RESTARTER_COMMAND,
            }
        )
        assert.equal(
            RESTART_RESTARTER_COMMAND,
            'sudo systemctl restart nemu-restarter'
        )
    })

    it('names the reason for every other refusal', () => {
        const codes = [
            'owner_required',
            'service_not_restartable',
            'service_not_down',
            'update_running',
            'os_update_running',
            'backup_running',
            'restore_running',
            'maintenance',
            'restart_running',
            'restart_failed',
        ]
        const refusals = codes.map((code) =>
            serviceRestartRefusal(new ApiError(code, 'refused'))
        )
        assert.equal(
            new Set(refusals.map(({ message }) => message)).size,
            codes.length
        )
        for (const { command } of refusals) assert.equal(command, null)
    })

    it('admits when it cannot tell why', () => {
        assert.deepEqual(serviceRestartRefusal(new Error('timed out')), {
            message: 'Nemu couldn’t ask for the restart. Try again.',
            command: null,
        })
    })
})
