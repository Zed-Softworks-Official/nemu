import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    ApiError,
    type OsStatus,
    type UpdateStatusResponse,
} from '@nemu/protocol'
import {
    homeTimezoneCopy,
    isShownOsUpdate,
    osUpdateView,
    type ShownOsUpdate,
    updateWindowOptions,
    updateWindowProblem,
    updateWindowRefusalCopy,
    waitingUpdates,
} from './update-copy.ts'

const NOW = Date.parse('2026-01-01T12:00:00Z')

function home(
    os: Partial<OsStatus> = {},
    newerReleaseAvailable = false
): UpdateStatusResponse {
    return {
        platformVersion: '0.4.10',
        channel: 'stable',
        newerReleaseAvailable,
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
        os: {
            osVersion: '0.3.0',
            board: 'pi5',
            osRelease: { result: 'noneToInstall' },
            updateWindow: {
                start: '03:00',
                end: '05:00',
                timezone: 'Europe/Berlin',
            },
            ...os,
        },
    }
}

const OFFERED = {
    osRelease: { result: 'available', osVersion: '0.4.0', releaseNotes: null },
} as const

const READY = {
    ...OFFERED,
    update: {
        step: 'readyToRestart',
        stepProgress: { done: 0, total: 0 },
        startedAt: '2026-01-01T10:00:00Z',
    },
    restartExpectedAt: '2026-01-02T02:00:00Z',
} as const

const waiting = (
    status: UpdateStatusResponse,
    now = NOW,
    device = 'Europe/Berlin'
) => waitingUpdates(status, status, now, device)

describe('What waits to be installed', () => {
    it('is nothing once both checks found nothing', () => {
        const status = home()
        assert.equal(waiting(status).title, 'Your Controller is up to date')
        assert.equal(waiting(status).install, null)
        assert.equal(
            waitingUpdates(status, null, NOW).title,
            'Checking for updates…'
        )
    })

    it('is not called up to date when the OS release check failed', () => {
        const status = home({ osRelease: { result: 'failed' } })
        assert.match(waiting(status).title, /couldn’t check/)
    })

    it('says when the Controller restarts, in the Home timezone', () => {
        const { title, detail, install } = waiting(home(READY))
        assert.equal(title, 'An update is waiting')
        assert.match(detail ?? '', /Jan 2/)
        assert.match(detail ?? '', /3:00/)
        assert.doesNotMatch(detail ?? '', /Home time/)
        assert.equal(install, 'osRelease')
    })

    it('says that a time is Home time on a device in another timezone', () => {
        for (const os of [READY, OFFERED]) {
            const { detail } = waiting(home(os), NOW, 'America/New_York')
            assert.match(detail ?? '', /3:00.* \(Home time\)\.$/)
        }
    })

    it('is known before the check for a newer Release ends, but not offered yet', () => {
        const { title, install } = waitingUpdates(home(READY), null, NOW)
        assert.equal(title, 'An update is waiting')
        assert.equal(install, null)
    })

    it('says so when the restart is due', () => {
        const due = Date.parse(READY.restartExpectedAt)
        assert.match(waiting(home(READY), due).detail ?? '', /any minute now/)
    })

    it('names the Update window while no restart time is known', () => {
        const { detail } = waiting(home(OFFERED))
        assert.match(detail ?? '', /Update window, 3:00.AM to 5:00.AM\./)
    })

    it('is one state for a Release and an OS release, and the Release goes first', () => {
        const both = waiting(home(READY, true))
        assert.equal(both.title, 'Updates are waiting')
        assert.match(both.detail ?? '', /Jan 2/)
        assert.equal(both.install, 'release')
    })
})

describe('The times to pick for an Update window', () => {
    it('are whole hours and the one that is set', () => {
        const values = (selected: string) =>
            updateWindowOptions(selected).map(({ value }) => value)
        assert.equal(values('03:00').length, 24)
        assert.deepEqual(values('03:30').slice(3, 5), ['03:00', '03:30'])
    })
})

describe('The Updating page of an OS update', () => {
    const step = (update: ShownOsUpdate) => osUpdateView(update).step
    const at = (
        step: Extract<ShownOsUpdate, { phase: 'osUpdating' }>['step']
    ) =>
        ({
            phase: 'osUpdating',
            step,
            stepProgress: { done: 0, total: 0 },
        }) as const

    it('counts four steps, and the restart is one of them', () => {
        assert.deepEqual(
            [
                at('downloading'),
                at('writing'),
                at('stoppingServices'),
                { phase: 'osRestarting', lastStep: 'restarting' } as const,
                at('checkingHealth'),
            ].map(step),
            [
                'Step 1 of 4: Downloading',
                'Step 2 of 4: Installing',
                'Step 3 of 4: Restarting',
                'Step 3 of 4: Restarting',
                'Step 4 of 4: Checking that everything works',
            ]
        )
    })

    it('can be left only while the Home works or the Controller is unreachable', () => {
        const leavable = (update: ShownOsUpdate) =>
            osUpdateView(update).leavable !== null
        assert.equal(leavable(at('downloading')), true)
        assert.equal(leavable(at('stoppingServices')), false)
        assert.equal(leavable({ phase: 'osRestarting', lastStep: null }), false)
        assert.equal(leavable({ phase: 'osUnreachable' }), true)
    })

    it('stays away while an automatic download runs', () => {
        assert.equal(
            isShownOsUpdate({ ...at('writing'), inBackground: true }),
            false
        )
        assert.equal(isShownOsUpdate(at('writing')), true)
    })
})

describe('The Update window', () => {
    it('is refused with the reason when it has no length', () => {
        const reason = 'The Update window must last at least 1 hour.'
        assert.equal(
            updateWindowProblem({ start: '03:00', end: '03:00' }),
            reason
        )
        assert.equal(
            updateWindowProblem({ start: '23:00', end: '01:00' }),
            null
        )
        assert.equal(
            updateWindowRefusalCopy(
                new ApiError('update_window_too_short', 'no', 400)
            ),
            reason
        )
        assert.equal(updateWindowRefusalCopy(new Error('offline')), null)
    })

    it('says when this phone or browser is in another timezone', () => {
        assert.equal(
            homeTimezoneCopy('Europe/Berlin', 'phone', 'Europe/Berlin'),
            'Times are in the Home timezone, Europe/Berlin.'
        )
        assert.match(
            homeTimezoneCopy('Europe/Berlin', 'phone', 'America/New_York'),
            /This phone is set to America\/New_York/
        )
        assert.match(
            homeTimezoneCopy('Europe/Berlin', 'browser', 'America/New_York'),
            /This browser is set to America\/New_York/
        )
    })
})
