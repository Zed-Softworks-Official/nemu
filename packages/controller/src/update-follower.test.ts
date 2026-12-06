import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import {
    ApiError,
    type SessionRole,
    type UpdateStatusResponse,
} from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'
import {
    createMemoryUpdateMemoryStore,
    UPDATE_POLL_MS,
    UpdateFollower,
    type UpdateMemoryStore,
} from './update-follower.ts'

const HOME = `nemu_${'a'.repeat(32)}`
const MINUTE = 60_000

const connections: ControllerConnection[] = []

beforeEach(() =>
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
)
afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
    mock.timers.reset()
})

function release(
    overrides: Partial<UpdateStatusResponse> = {}
): UpdateStatusResponse {
    return {
        platformVersion: '0.3.0',
        channel: 'stable',
        newerReleaseAvailable: true,
        availableRelease: { platformVersion: '0.4.0' },
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
        ...overrides,
    }
}

function home(
    options: Partial<ConstructorParameters<typeof FakeController>[0]> = {}
): FakeController {
    const controller = new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        role: 'owner',
        ...options,
    })
    controller.releaseStatus = release()
    return controller
}

function connect(
    controller: FakeController,
    updateMemoryStore: UpdateMemoryStore = createMemoryUpdateMemoryStore()
): ControllerConnection {
    const connection = new ControllerConnection({
        controllerId: HOME,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        reprobeIntervalMs: 1_000,
        updateMemoryStore,
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    return connection
}

const RUNNING_INSTALL: UpdateStatusResponse['update'] = {
    kind: 'install',
    steps: ['preparing', 'installing', 'checkingHealth'],
    step: 'installing',
    stepProgress: { done: 1, total: 5 },
    stuck: false,
}

function deferred<T>(): {
    promise: Promise<T>
    resolve: (value: T) => void
} {
    let resolve: (value: T) => void = () => {}
    const promise = new Promise<T>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

function heldFollower() {
    const statusRead = deferred<UpdateStatusResponse>()
    const roleRead = deferred<SessionRole>()
    const follower = new UpdateFollower({
        store: createMemoryUpdateMemoryStore(),
        source: {
            controllerId: () => HOME,
            readReleaseStatus: () => statusRead.promise,
            probeLan: async () => null,
            readRole: () => roleRead.promise,
        },
    })
    const heard: string[] = []
    follower.subscribe((update) => heard.push(update.phase))
    return { follower, statusRead, roleRead, heard }
}

function pauseCoreOnAccept(controller: FakeController): void {
    const start = controller.startReleaseUpdate.bind(controller)
    controller.startReleaseUpdate = (...args) => {
        const response = start(...args)
        controller.restart()
        return response
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve))
    }
}

async function pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 1_000) {
        mock.timers.tick(Math.min(1_000, left))
        await settle()
    }
}

describe('Update follower', () => {
    it('follows an Update from Core, the LAN status endpoint and back to its result', async () => {
        const controller = home()
        const connection = connect(controller)
        await connection.start()
        assert.deepEqual(connection.getFollowedUpdate(), { phase: 'idle' })

        await connection.installRelease('0.4.0')
        await settle()
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'updating',
            kind: 'install',
            steps: ['preparing', 'installing', 'checkingHealth'],
            step: 'preparing',
            stepProgress: { done: 0, total: 0 },
            ownerDetails: {
                targetPlatformVersion: '0.4.0',
                previousPlatformVersion: '0.3.0',
            },
        })

        controller.restart()
        controller.updaterServing = false
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        controller.updaterServing = true
        controller.advanceUpdate('installing', { done: 2, total: 5 })
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'updating',
            kind: 'install',
            steps: ['preparing', 'installing', 'checkingHealth'],
            step: 'installing',
            stepProgress: { done: 2, total: 5 },
            ownerDetails: {
                targetPlatformVersion: '0.4.0',
                previousPlatformVersion: '0.3.0',
            },
        })

        controller.finishReleaseUpdate('rollbackStuck')
        await pass(UPDATE_POLL_MS + 10_000)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'rollbackStuck',
        })

        controller.finishReleaseUpdate('rolledBack')
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'finished',
            result: { outcome: 'rolledBack', reason: 'healthCheckFailed' },
        })
    })

    it('reports the Controller unreachable after 45 minutes of silence during an Update', async () => {
        const controller = home()
        const connection = connect(controller)
        await connection.start()
        await connection.installRelease('0.4.0')
        await settle()

        controller.restart()
        controller.updaterServing = false
        await pass(44 * MINUTE)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        await pass(MINUTE + UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'unreachable',
        })

        controller.finishReleaseUpdate('installed')
        await pass(UPDATE_POLL_MS + 10_000)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'finished',
            result: { outcome: 'installed', platformVersion: '0.4.0' },
        })
    })

    it('follows an Update over Relay to its result after Core restarts', async () => {
        const controller = home({ lanReachable: false })
        controller.updaterServing = false
        const connection = connect(controller)
        await connection.start()
        await connection.installRelease('0.4.0')
        await settle()

        controller.restart()
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        controller.finishReleaseUpdate('installed')
        await pass(UPDATE_POLL_MS + 10_000)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'finished',
            result: { outcome: 'installed', platformVersion: '0.4.0' },
        })
    })

    it('starts in restarting over Relay after an app restart during an Update', async () => {
        const store = createMemoryUpdateMemoryStore()
        const first = home({ lanReachable: false })
        const before = connect(first, store)
        await before.start()
        await before.installRelease('0.4.0')
        await settle()
        before.stop()

        const controller = home({ lanReachable: false })
        controller.restart()
        const connection = connect(controller, store)
        await connection.start()

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })
    })

    it('shows the Update on first connect at home while Core does not answer', async () => {
        const controller = home()
        controller.startReleaseUpdate({
            type: 'install',
            via: 'lan',
            platformVersion: '0.4.0',
        })
        controller.restart()
        const connection = connect(controller)

        await connection.start()

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'updating',
            kind: 'install',
            steps: ['preparing', 'installing', 'checkingHealth'],
            step: 'preparing',
            stepProgress: { done: 0, total: 0 },
        })
    })

    it('never shows a Member the Owner details, even when a response carries them', async () => {
        const controller = home({ role: 'member' })
        controller.releaseStatus = release({
            maintenanceMode: true,
            update: {
                kind: 'install',
                steps: ['preparing', 'installing', 'checkingHealth'],
                step: 'checkingHealth',
                stepProgress: { done: 12, total: 60 },
                stuck: false,
                targetPlatformVersion: '0.4.0',
                previousPlatformVersion: '0.3.0',
            },
        })
        const connection = connect(controller)
        await connection.start()

        await connection.getReleaseStatus()
        await settle()
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'updating',
            kind: 'install',
            steps: ['preparing', 'installing', 'checkingHealth'],
            step: 'checkingHealth',
            stepProgress: { done: 12, total: 60 },
        })

        controller.releaseStatus = release({
            lastUpdateResult: {
                outcome: 'rolledBack',
                reason: 'recreateFailed',
            },
        })
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'finished',
            result: { outcome: 'rolledBack' },
        })
    })

    it('shows restarting over Relay when Core goes quiet before it reports the Update', async () => {
        const controller = home({ lanReachable: false })
        controller.updaterServing = false
        pauseCoreOnAccept(controller)
        const connection = connect(controller)
        await connection.start()
        await connection.getReleaseStatus()

        await connection.installRelease('0.4.0')
        await settle()
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        controller.finishReleaseUpdate('installed')
        await pass(UPDATE_POLL_MS + 10_000)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'finished',
            result: { outcome: 'installed', platformVersion: '0.4.0' },
        })
    })

    it('starts in restarting after an app restart right after an accepted install', async () => {
        const store = createMemoryUpdateMemoryStore()
        const first = home({ lanReachable: false })
        first.updaterServing = false
        pauseCoreOnAccept(first)
        const before = connect(first, store)
        await before.start()
        await before.installRelease('0.4.0')
        before.stop()

        const controller = home({ lanReachable: false })
        controller.updaterServing = false
        controller.restart()
        const connection = connect(controller, store)
        await connection.start()
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })
    })

    it('follows the LAN status endpoint when Core goes quiet before it reports the Update', async () => {
        const controller = home()
        pauseCoreOnAccept(controller)
        const connection = connect(controller)
        await connection.start()

        await connection.installRelease('0.4.0')
        await settle()

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'updating',
            kind: 'install',
            steps: ['preparing', 'installing', 'checkingHealth'],
            step: 'preparing',
            stepProgress: { done: 0, total: 0 },
        })
    })

    it('reports the Controller unreachable after 45 minutes when only the Updater answers and no Update runs', async () => {
        const controller = home()
        const connection = connect(controller)
        await connection.start()
        await connection.installRelease('0.4.0')
        await settle()

        controller.restart()
        controller.advanceUpdate('installing', { done: 1, total: 5 })
        const release = controller.releaseStatus
        if (release) release.update = undefined
        await pass(44 * MINUTE)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        await pass(MINUTE + UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'unreachable',
        })
    })

    it('applies Release status reads in the order they arrive', async () => {
        const saved = deferred<void>()
        const installed = release({
            lastUpdateResult: {
                outcome: 'installed',
                platformVersion: '0.4.0',
            },
        })
        const follower = new UpdateFollower({
            store: { load: async () => null, save: () => saved.promise },
            source: {
                controllerId: () => HOME,
                readReleaseStatus: async () => installed,
                probeLan: async () => null,
                readRole: async () => 'owner',
            },
        })

        void follower.observe(release({ update: RUNNING_INSTALL }))
        void follower.observe(installed)
        await settle()
        saved.resolve()
        await pass(2 * UPDATE_POLL_MS)

        assert.deepEqual(follower.current(), {
            phase: 'finished',
            result: { outcome: 'installed', platformVersion: '0.4.0' },
        })
    })

    it('follows an install on a Controller that predates the Update fields to its new Release', async () => {
        const controller = home({ lanReachable: false })
        controller.updaterServing = false
        controller.reportsUpdates = false
        const connection = connect(controller)
        await connection.start()
        await connection.getReleaseStatus()

        await connection.installRelease('0.4.0')
        await settle()
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        controller.restart()
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        controller.finishReleaseUpdate('installed')
        await pass(UPDATE_POLL_MS + 10_000)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'finished',
            result: { outcome: 'installed', platformVersion: '0.4.0' },
        })
    })

    it('stays idle for a Controller that predates the Update fields', async () => {
        const controller = home()
        controller.releaseStatus = release({ maintenanceMode: true })
        const connection = connect(controller)
        await connection.start()

        await connection.getReleaseStatus()
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(connection.getFollowedUpdate(), { phase: 'idle' })
    })

    it('ignores a Release status read that finishes after it stops', async () => {
        const { follower, statusRead, roleRead, heard } = heldFollower()
        follower.expectUpdate('install')
        follower.stop()

        statusRead.resolve(release({ update: RUNNING_INSTALL }))
        roleRead.resolve('owner')
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(follower.current(), { phase: 'idle' })
        assert.deepEqual(heard, ['idle', 'idle'])
    })

    it('ignores a role read that finishes after it stops', async () => {
        const { follower, roleRead, heard } = heldFollower()
        void follower.observe(release({ update: RUNNING_INSTALL }))
        await settle()
        follower.stop()

        roleRead.resolve('owner')
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(follower.current(), { phase: 'idle' })
        assert.deepEqual(heard, ['idle', 'idle'])
    })

    it('ignores an app Release status read that finishes after the connection stops', async () => {
        const controller = home()
        controller.releaseStatus = release({ update: RUNNING_INSTALL })
        const connection = connect(controller)
        await connection.start()

        const read = connection.getReleaseStatus()
        connection.stop()
        await read
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(connection.getFollowedUpdate(), { phase: 'idle' })
    })

    it('reads Release status as soon as a Command is refused for maintenance', async () => {
        const controller = home()
        const connection = connect(controller)
        await connection.start()
        controller.startReleaseUpdate({
            type: 'install',
            via: 'relay',
            platformVersion: '0.4.0',
        })

        const result = await connection.sendCommand({
            deviceId: 'lamp',
            payload: { on: true },
        })
        await settle()

        assert.equal(result.error?.code, 'maintenance')
        assert.equal(connection.getFollowedUpdate().phase, 'updating')
    })

    it('reads Release status as soon as a Command request is refused for maintenance', async () => {
        const controller = home()
        const connection = connect(controller)
        await connection.start()
        controller.startReleaseUpdate({
            type: 'install',
            via: 'relay',
            platformVersion: '0.4.0',
        })
        controller.commandResult = () => {
            throw new ApiError(
                'maintenance',
                'the Home is in Maintenance mode for an Update or a restore',
                409
            )
        }

        await assert.rejects(
            connection.sendCommand({ deviceId: 'lamp', payload: {} }),
            { code: 'maintenance' }
        )
        await settle()

        assert.equal(connection.getFollowedUpdate().phase, 'updating')
    })
})
