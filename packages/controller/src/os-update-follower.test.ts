import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import {
    type InstallOsReleaseErrorCode,
    installOsReleaseErrorCode,
    type LanUpdateStatus,
    type OsStatus,
    type UpdateStatusResponse,
} from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    type FollowedUpdate,
    OS_UPDATE_SILENCE_LIMIT_MS,
} from './followed-update.ts'
import {
    FakeController,
    type FakeOsUpdateEnding,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'
import { osUpdateNotice } from './update-copy.ts'
import {
    createMemoryUpdateMemoryStore,
    UPDATE_POLL_MS,
    UpdateFollower,
    type UpdateMemoryStore,
} from './update-follower.ts'

const HOME = `nemu_${'a'.repeat(32)}`
const START = Date.parse('2026-01-01T00:00:00Z')
const MINUTE = 60_000

const connections: ControllerConnection[] = []
const followers: UpdateFollower[] = []

beforeEach(() =>
    mock.timers.enable({
        apis: ['setTimeout', 'setInterval', 'Date'],
        now: START,
    })
)
afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
    for (const follower of followers.splice(0)) follower.stop()
    mock.timers.reset()
})

const OFFERED: OsStatus = {
    osVersion: '0.3.0',
    board: 'pi5',
    osRelease: {
        result: 'available',
        osVersion: '0.4.0',
        releaseNotes: '- Newer kernel',
    },
    updateWindow: { start: '03:00', end: '05:00', timezone: 'Europe/London' },
}

const EARLIER_RESULT: NonNullable<OsStatus['lastUpdateResult']> = {
    outcome: 'failed',
    error: 'the drive is full',
    startedAt: '2025-12-30T02:00:00Z',
    finishedAt: '2025-12-30T02:04:00Z',
    osVersion: '0.4.0',
}

function release(os: Partial<OsStatus> = {}): UpdateStatusResponse {
    return {
        platformVersion: '0.4.10',
        channel: 'stable',
        newerReleaseAvailable: false,
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
        os: { ...structuredClone(OFFERED), ...os },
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

async function connect(
    controller: FakeController,
    updateMemoryStore: UpdateMemoryStore = createMemoryUpdateMemoryStore()
): Promise<ControllerConnection> {
    const connection = new ControllerConnection({
        controllerId: HOME,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        reprobeIntervalMs: 1_000,
        updateMemoryStore,
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    return connection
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

function osUpdate(
    step: NonNullable<OsStatus['update']>['step'],
    startedAt = '2026-01-01T00:00:00Z'
): NonNullable<OsStatus['update']> {
    return { step, stepProgress: { done: 0, total: 0 }, startedAt }
}

const LINKS = [
    { link: 'a Local link', options: {} },
    { link: 'the Relay', options: { lanReachable: false } },
] as const

function onLink(
    options: (typeof LINKS)[number]['options'],
    ending: FakeOsUpdateEnding
): FakeController {
    const controller = home(options)
    controller.osUpdateEnding = ending
    if ('lanReachable' in options) {
        controller.clientNetwork.homeNetwork = false
    }
    return controller
}

function phasesOf(connection: ControllerConnection): string[] {
    const phases: string[] = []
    connection.subscribeFollowedUpdate((update) => {
        const phase =
            update.phase === 'osUpdating'
                ? `osUpdating ${update.step}`
                : update.phase
        if (phases.at(-1) !== phase) phases.push(phase)
    })
    return phases
}

for (const { link, options } of LINKS) {
    const atHome = !('lanReachable' in options)

    describe(`An OS update over ${link}`, () => {
        it('is followed from the download to the new version', async () => {
            const connection = await connect(onLink(options, 'installed'))
            const phases = phasesOf(connection)

            assert.deepEqual(await connection.installOsRelease(), {
                started: true,
            })
            await settle()
            assert.deepEqual(connection.getFollowedUpdate(), {
                phase: 'osUpdating',
                step: 'downloading',
                stepProgress: { done: 0, total: 100 },
                ownerDetails: {
                    targetOsVersion: '0.4.0',
                    previousOsVersion: '0.3.0',
                },
            })

            await pass(4 * MINUTE)

            assert.deepEqual(connection.getFollowedUpdate(), {
                phase: 'osFinished',
                result: {
                    outcome: 'installed',
                    startedAt: '2026-01-01T00:00:00.000Z',
                    finishedAt: '2026-01-01T00:02:30.000Z',
                    osVersion: '0.4.0',
                },
            })
            assert.deepEqual(phases, [
                'idle',
                'osUpdating downloading',
                'osUpdating writing',
                'osUpdating stoppingServices',
                'osRestarting',
                'osUpdating checkingHealth',
                'osFinished',
            ])
        })

        it('is followed back to the previous version, with the reason', async () => {
            const connection = await connect(onLink(options, 'fellBack'))
            const phases = phasesOf(connection)

            await connection.installOsRelease()
            await pass(5 * MINUTE)

            const update = connection.getFollowedUpdate()
            assert.ok(update.phase === 'osFinished')
            assert.ok(update.result.outcome === 'fellBack')
            assert.deepEqual(update.result.reason, {
                kind: 'unhealthy',
                service: 'zigbee',
            })
            assert.deepEqual(phases.slice(3), [
                'osUpdating stoppingServices',
                'osRestarting',
                ...(atHome
                    ? [
                          'osUpdating checkingHealth',
                          'osUpdating fallingBack',
                          'osRestarting',
                      ]
                    : []),
                'osFinished',
            ])
        })

        it('is unreachable exactly at the silence limit and not before', async () => {
            const controller = onLink(options, 'neverAnswers')
            const connection = await connect(controller)
            let lastHeard = 0
            let unreachableAt = 0
            connection.subscribeFollowedUpdate(({ phase }) => {
                if (phase === 'osUpdating') lastHeard = Date.now()
                if (phase === 'osUnreachable') unreachableAt ||= Date.now()
            })

            await connection.installOsRelease()
            await pass(OS_UPDATE_SILENCE_LIMIT_MS)
            assert.equal(connection.getFollowedUpdate().phase, 'osRestarting')

            await pass(MINUTE)
            assert.deepEqual(connection.getFollowedUpdate(), {
                phase: 'osUnreachable',
            })
            assert.equal(unreachableAt - lastHeard, OS_UPDATE_SILENCE_LIMIT_MS)

            controller.finishOsUpdate({ outcome: 'installed' })
            await pass(2 * UPDATE_POLL_MS + 10_000)
            assert.equal(connection.getFollowedUpdate().phase, 'osFinished')
        })

        it('resumes as restarting in an app that was closed meanwhile', async () => {
            const store = createMemoryUpdateMemoryStore()
            const controller = onLink(options, 'installed')
            const before = await connect(controller, store)
            await before.installOsRelease()
            await pass(25_000)
            before.stop()
            await pass(10_000)

            const connection = await connect(controller, store)
            assert.deepEqual(connection.getFollowedUpdate(), {
                phase: 'osRestarting',
                lastStep: 'stoppingServices',
            })

            await pass(3 * MINUTE)
            assert.equal(connection.getFollowedUpdate().phase, 'osFinished')
        })

        it('shows its end to an app that opens only after it', async () => {
            const store = createMemoryUpdateMemoryStore()
            const controller = onLink(options, 'fellBack')
            const before = await connect(controller, store)
            await before.installOsRelease()
            await pass(20_000)
            before.stop()
            await pass(5 * MINUTE)

            const connection = await connect(controller, store)
            await pass(UPDATE_POLL_MS)

            assert.equal(connection.getFollowedUpdate().phase, 'osFinished')
        })

        it('is refused to a Member and not expected', async () => {
            const controller = onLink(options, 'installed')
            controller.role = 'member'
            const connection = await connect(controller)

            await assert.rejects(connection.installOsRelease(), {
                code: 'owner_required',
            })
            await pass(UPDATE_POLL_MS)

            assert.deepEqual(controller.osReleaseInstalls, [])
            assert.deepEqual(connection.getFollowedUpdate(), { phase: 'idle' })
        })

        for (const code of Object.values(installOsReleaseErrorCode)) {
            it(`hands on the refusal ${code}`, async () => {
                await refusedWith(onLink(options, 'installed'), code)
            })
        }
    })
}

async function refusedWith(
    controller: FakeController,
    code: InstallOsReleaseErrorCode
): Promise<void> {
    controller.osReleaseInstallRefusal = code
    const connection = await connect(controller)
    await assert.rejects(connection.installOsRelease(), { code })
    await pass(UPDATE_POLL_MS)
    assert.deepEqual(connection.getFollowedUpdate(), { phase: 'idle' })
}

describe('An OS update heard from the Updater at home', () => {
    it('shows on first connect while Core does not answer', async () => {
        const controller = home()
        controller.beginOsUpdate()
        controller.advanceOsUpdate('checkingHealth', { done: 12, total: 60 })
        controller.restart()

        const connection = await connect(controller)
        await settle()

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'osUpdating',
            step: 'checkingHealth',
            stepProgress: { done: 12, total: 60 },
        })

        controller.finishOsUpdate({ outcome: 'installed' })
        await pass(2 * UPDATE_POLL_MS + 10_000)
        assert.equal(connection.getFollowedUpdate().phase, 'osFinished')
    })

    it('keeps the silence limit away for as long as the Updater answers', async () => {
        const controller = home()
        const connection = await connect(controller)
        controller.beginOsUpdate()
        await connection.getReleaseStatus()
        controller.advanceOsUpdate('checkingHealth')
        controller.restart()

        await pass(OS_UPDATE_SILENCE_LIMIT_MS + MINUTE)

        assert.equal(connection.getFollowedUpdate().phase, 'osUpdating')
    })
})

describe('What a Member sees of an OS update', () => {
    it('is its step and how it ended, even when a response carries more', async () => {
        const controller = home()
        controller.role = 'member'
        controller.beginOsUpdate()
        const connection = await connect(controller)
        await connection.getReleaseStatus()
        await settle()
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'osUpdating',
            step: 'downloading',
            stepProgress: { done: 0, total: 100 },
            inBackground: true,
        })

        await pass(1_000)
        controller.finishOsUpdate({
            outcome: 'fellBack',
            reason: { kind: 'didNotStart' },
        })
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'osFinished',
            result: {
                outcome: 'fellBack',
                startedAt: '2026-01-01T00:00:00.000Z',
                finishedAt: '2026-01-01T00:00:01.000Z',
            },
        })
    })
})

function follow(
    readings: (OsStatus | UpdateStatusResponse | 'silent')[],
    {
        lan = null,
        store = createMemoryUpdateMemoryStore(),
    }: { lan?: LanUpdateStatus | null; store?: UpdateMemoryStore } = {}
): {
    follower: UpdateFollower
    heard: FollowedUpdate['phase'][]
} {
    const [first = 'silent', ...rest] = readings
    let current = first
    const follower = new UpdateFollower({
        store,
        source: {
            controllerId: () => HOME,
            readReleaseStatus: async () => {
                const reading = current
                current = rest.shift() ?? current
                if (reading === 'silent') throw new Error('offline')
                return 'platformVersion' in reading ? reading : release(reading)
            },
            probeLan: async () => lan,
            readRole: async () => 'owner',
        },
    })
    followers.push(follower)
    const heard: FollowedUpdate['phase'][] = []
    follower.subscribe(({ phase }) => {
        if (heard.at(-1) !== phase) heard.push(phase)
    })
    return { follower, heard }
}

function lanOsUpdate(
    step: NonNullable<LanUpdateStatus['osUpdate']>['step']
): LanUpdateStatus {
    return {
        updating: false,
        kind: null,
        step: null,
        stepProgress: null,
        osUpdate: { step, stepProgress: { done: 5, total: 100 } },
    }
}

describe('Which OS update a result belongs to', () => {
    const ended = {
        outcome: 'installed',
        startedAt: '2026-01-01T00:00:00Z',
        finishedAt: '2026-01-01T00:10:00Z',
    } as const

    it('is never an earlier one that is still the last result', async () => {
        const waiting = { ...OFFERED, lastUpdateResult: EARLIER_RESULT }
        const { follower, heard } = follow([
            waiting,
            waiting,
            'silent',
            waiting,
        ])
        await follower.observe(release(waiting))

        follower.expectUpdate('osUpdate')
        await settle()
        await pass(11 * MINUTE)

        assert.deepEqual(heard, ['idle', 'osRestarting', 'idle'])
    })

    it('is the asked-for one when it began and ended unseen', async () => {
        const waiting = { ...OFFERED, lastUpdateResult: EARLIER_RESULT }
        const { follower, heard } = follow([
            waiting,
            'silent',
            { ...OFFERED, lastUpdateResult: ended },
        ])
        await follower.observe(release(waiting))

        follower.expectUpdate('osUpdate')
        await settle()
        await pass(2 * UPDATE_POLL_MS)

        assert.deepEqual(heard, ['idle', 'osRestarting', 'osFinished'])
    })

    it('stays open when nothing is known of the result before it', async () => {
        const { follower, heard } = follow([
            { ...OFFERED, lastUpdateResult: EARLIER_RESULT },
        ])

        follower.expectUpdate('osUpdate')
        await settle()
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(heard, ['idle'])
    })

    it('is not the followed one when another ran after it', async () => {
        const { follower, heard } = follow([
            {
                ...OFFERED,
                lastUpdateResult: {
                    ...ended,
                    startedAt: '2026-01-02T00:00:00Z',
                    finishedAt: '2026-01-02T00:10:00Z',
                },
            },
        ])
        await follower.observe(release({ update: osUpdate('restarting') }))
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(heard, ['idle', 'osUpdating', 'idle'])
    })

    it('is the one heard at home, not an older one still in memory', async () => {
        const store = createMemoryUpdateMemoryStore()
        await store.save(HOME, {
            kind: 'osUpdate',
            heardAt: START - 30 * 24 * 60 * MINUTE,
            startedAt: '2025-12-02T02:00:00Z',
            lastStep: 'restarting',
            earlierResultAt: null,
        })
        const { follower, heard } = follow(
            ['silent', { ...OFFERED, lastUpdateResult: ended }],
            { lan: lanOsUpdate('checkingHealth'), store }
        )

        await follower.resume()
        await pass(2 * UPDATE_POLL_MS)

        assert.deepEqual(heard, [
            'idle',
            'osRestarting',
            'osUpdating',
            'osFinished',
        ])
    })

    it('is the asked-for one when an earlier start of the same release failed', async () => {
        const controller = home()
        const connection = await connect(controller)
        await connection.getReleaseStatus()
        controller.releaseStatus = release({
            update: osUpdate('readyToRestart', EARLIER_RESULT.startedAt),
            lastUpdateResult: EARLIER_RESULT,
        })
        const phases = phasesOf(connection)

        await connection.installOsRelease()
        await pass(4 * MINUTE)

        assert.deepEqual(phases, [
            'idle',
            'osUpdating stoppingServices',
            'osRestarting',
            'osUpdating checkingHealth',
            'osFinished',
        ])
    })
})

describe('A release that waits for its restart', () => {
    const ready = { ...OFFERED, update: osUpdate('readyToRestart') }

    it('is not a running OS update', async () => {
        const { follower, heard } = follow([ready])
        await follower.observe(release(ready))
        await pass(MINUTE)

        assert.deepEqual(heard, ['idle'])
    })

    it('ends following without a result when its start was cut off', async () => {
        const { follower, heard } = follow(['silent', ready])
        await follower.observe(
            release({ update: osUpdate('stoppingServices') })
        )
        await pass(3 * MINUTE)

        assert.deepEqual(heard, ['idle', 'osUpdating', 'osRestarting', 'idle'])
    })

    it('reports a start that failed', async () => {
        const { follower } = follow([
            {
                ...ready,
                lastUpdateResult: {
                    outcome: 'failed',
                    error: 'a service did not stop',
                    startedAt: ready.update.startedAt,
                    finishedAt: '2026-01-01T00:00:04Z',
                },
            },
        ])
        await follower.observe(
            release({ update: osUpdate('stoppingServices') })
        )
        await pass(UPDATE_POLL_MS)

        assert.equal(follower.current().phase, 'osFinished')
    })

    it('is followed again when the Controller restarts right after the download', async () => {
        const { follower, heard } = follow([
            ready,
            'silent',
            { ...OFFERED, update: osUpdate('checkingHealth') },
        ])
        await follower.observe(release({ update: osUpdate('writing') }))
        await pass(3 * UPDATE_POLL_MS)

        assert.deepEqual(heard, [
            'idle',
            'osUpdating',
            'idle',
            'osRestarting',
            'osUpdating',
        ])
    })

    it('resumes as restarting in an app reloaded during the restart after the download', async () => {
        const store = createMemoryUpdateMemoryStore()
        const downloading = { ...OFFERED, update: osUpdate('downloading') }
        const before = follow([downloading, ready, 'silent'], { store })
        before.follower.expectUpdate('osUpdate')
        await settle()
        await pass(2 * MINUTE)
        before.follower.stop()

        const after = follow(['silent'], { store })
        await after.follower.resume()
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(after.follower.current(), {
            phase: 'osRestarting',
            lastStep: 'readyToRestart',
        })
    })

    it('is left alone when a device wakes long after the download and hears nothing', async () => {
        const { follower, heard } = follow(['silent', ready])
        await follower.observe(release({ update: osUpdate('writing') }))
        await follower.observe(release(ready))

        mock.timers.tick(60 * MINUTE)
        await settle()
        await pass(MINUTE)

        assert.deepEqual(heard, ['idle', 'osUpdating', 'idle'])
    })

    it('is left alone when the Controller goes silent later', async () => {
        const { follower, heard } = follow([...Array(20).fill(ready), 'silent'])
        await follower.observe(release({ update: osUpdate('writing') }))
        await pass(5 * MINUTE)

        assert.deepEqual(heard, ['idle', 'osUpdating', 'idle'])
    })
})

describe('An OS update next to an Update', () => {
    const updating: UpdateStatusResponse = {
        ...release(),
        update: {
            kind: 'install',
            steps: ['preparing', 'installing', 'checkingHealth'],
            step: 'installing',
            stepProgress: { done: 1, total: 5 },
            stuck: false,
        },
    }
    const lanUpdate: LanUpdateStatus = {
        updating: true,
        kind: 'install',
        step: 'installing',
        stepProgress: { done: 1, total: 5 },
    }

    it('is followed after the Update ends', async () => {
        const { follower, heard } = follow([
            { ...OFFERED, update: osUpdate('downloading') },
        ])
        await follower.observe(updating)
        await pass(2 * UPDATE_POLL_MS)

        assert.deepEqual(heard, ['idle', 'updating', 'idle', 'osUpdating'])
    })

    it('does not hide how the Update ended when it is heard at home first', async () => {
        const rolledBack: UpdateStatusResponse = {
            ...release({ update: osUpdate('downloading') }),
            lastUpdateResult: {
                outcome: 'rolledBack',
                reason: 'healthCheckFailed',
            },
        }
        const { follower, heard } = follow(['silent', rolledBack], {
            lan: lanOsUpdate('downloading'),
        })
        await follower.observe(updating)
        await pass(3 * UPDATE_POLL_MS)

        assert.deepEqual(heard, [
            'idle',
            'updating',
            'osUpdating',
            'finished',
            'osUpdating',
        ])
    })

    it('still reports its end when the next Update is heard at home first', async () => {
        const { follower, heard } = follow(
            [
                'silent',
                {
                    ...updating,
                    os: {
                        ...OFFERED,
                        lastUpdateResult: {
                            outcome: 'installed',
                            startedAt: '2026-01-01T00:00:00Z',
                            finishedAt: '2026-01-01T00:00:04Z',
                        },
                    },
                },
            ],
            { lan: lanUpdate }
        )
        await follower.observe(release({ update: osUpdate('checkingHealth') }))
        await pass(3 * UPDATE_POLL_MS)

        assert.deepEqual(heard, [
            'idle',
            'osUpdating',
            'updating',
            'osFinished',
            'updating',
        ])
    })

    it('gives way to an Update heard at home while it waits for its restart', async () => {
        const ready = release({ update: osUpdate('readyToRestart') })
        const { follower, heard } = follow(
            [
                'silent',
                {
                    ...ready,
                    lastUpdateResult: {
                        outcome: 'rolledBack',
                        reason: 'healthCheckFailed',
                    },
                },
            ],
            { lan: lanUpdate }
        )
        await follower.observe(release({ update: osUpdate('writing') }))
        await follower.observe(ready)
        await pass(2 * UPDATE_POLL_MS)

        assert.deepEqual(heard, [
            'idle',
            'osUpdating',
            'idle',
            'updating',
            'finished',
        ])
    })
})

describe('An OS update nobody here asked for', () => {
    it('stays in the background until the Controller stops its services', async () => {
        const { follower } = follow([
            { ...OFFERED, update: osUpdate('writing') },
            { ...OFFERED, update: osUpdate('stoppingServices') },
        ])
        await follower.observe(release({ update: osUpdate('downloading') }))
        const background = () => {
            const update = follower.current()
            return 'inBackground' in update && update.inBackground === true
        }
        assert.equal(background(), true)

        await pass(UPDATE_POLL_MS)
        assert.equal(background(), true)

        await pass(UPDATE_POLL_MS)
        assert.deepEqual(follower.current(), {
            phase: 'osUpdating',
            step: 'stoppingServices',
            stepProgress: { done: 0, total: 0 },
        })
    })

    it('does not announce a download that failed', async () => {
        const { follower } = follow([
            {
                ...OFFERED,
                lastUpdateResult: {
                    ...EARLIER_RESULT,
                    startedAt: '2026-01-01T00:00:00Z',
                    finishedAt: '2026-01-01T00:00:04Z',
                },
            },
        ])
        await follower.observe(release({ update: osUpdate('downloading') }))
        await pass(UPDATE_POLL_MS)

        const ended = follower.current()
        assert.equal(ended.phase, 'osFinished')
        assert.equal(osUpdateNotice(ended, true), null)
    })

    it('stays in the background after one that was asked for here', async () => {
        const store = createMemoryUpdateMemoryStore()
        const first = { ...OFFERED, update: osUpdate('downloading') }
        const before = follow([first], { store })
        await before.follower.observe(release(first))
        before.follower.expectUpdate('osUpdate')
        await settle()
        before.follower.stop()

        const next = {
            ...OFFERED,
            update: {
                ...osUpdate('downloading'),
                startedAt: '2026-01-08T00:00:00Z',
            },
        }
        const after = follow([next], { store })
        await after.follower.resume()
        await pass(UPDATE_POLL_MS)
        assert.equal('inBackground' in after.follower.current(), true)
    })

    it('comes to the front once an Owner asks for it, also after a reload', async () => {
        const store = createMemoryUpdateMemoryStore()
        const downloading = { ...OFFERED, update: osUpdate('downloading') }
        const before = follow([downloading], { store })
        await before.follower.observe(release(downloading))
        before.follower.expectUpdate('osUpdate')
        await settle()
        assert.equal('inBackground' in before.follower.current(), false)
        before.follower.stop()

        const after = follow([downloading], { store })
        await after.follower.resume()
        await pass(UPDATE_POLL_MS)
        assert.equal(after.follower.current().phase, 'osUpdating')
        assert.equal('inBackground' in after.follower.current(), false)
    })
})

describe('A device that slept through the silence of an OS update', () => {
    it('listens again before it says that the Controller is unreachable', async () => {
        const { follower, heard } = follow([
            ...Array(3).fill('silent'),
            {
                ...OFFERED,
                lastUpdateResult: {
                    outcome: 'installed',
                    startedAt: '2026-01-01T00:00:00Z',
                    finishedAt: '2026-01-01T00:10:00Z',
                },
            },
        ])
        await follower.observe(release({ update: osUpdate('restarting') }))
        await pass(2 * UPDATE_POLL_MS)

        mock.timers.tick(5 * 60 * MINUTE)
        await settle()
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(heard, [
            'idle',
            'osUpdating',
            'osRestarting',
            'osFinished',
        ])
    })

    it('says so when the Controller still does not answer', async () => {
        const { follower } = follow(['silent'])
        await follower.observe(release({ update: osUpdate('restarting') }))

        mock.timers.tick(5 * 60 * MINUTE)
        await settle()
        assert.equal(follower.current().phase, 'osRestarting')

        await pass(MINUTE + UPDATE_POLL_MS)
        assert.equal(follower.current().phase, 'osUnreachable')
    })
})
