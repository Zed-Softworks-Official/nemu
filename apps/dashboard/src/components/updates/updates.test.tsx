import {
    ControllerConnection,
    createMemoryAttentionDismissalStore,
    OS_UPDATE_SILENCE_LIMIT_MS,
    UPDATE_POLL_MS,
} from '@nemu/controller'
import {
    FakeController,
    type FakeOsUpdateEnding,
} from '@nemu/controller/testing'
import { MAINTENANCE_MODE } from '@nemu/controller/update-copy'
import { UpdatesProvider } from '@nemu/controller/updates'
import type { OsStatus } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateGate } from '~/components/update-gate'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { chooseOption } from '~/test/select-testing'
import { FallbackBanner } from './fallback-notice'
import { UpdatesSettings } from './updates-settings'

const site = vi.hoisted(() => ({
    channel: 'stable' as 'stable' | 'canary',
    leave: vi.fn<(url: string) => void>(),
    pathname: '/settings',
    search: 'section=updates',
}))

vi.mock('~/lib/dashboard-channel', () => ({
    get DASHBOARD_CHANNEL() {
        return site.channel
    },
    get OTHER_DASHBOARD_URL() {
        return site.channel === 'stable'
            ? 'https://canary.nemu.test'
            : 'https://app.nemu.test'
    },
}))

vi.mock('~/lib/navigate-away', () => ({
    navigateAway: (url: string) => site.leave(url),
}))

vi.mock('next/navigation', () => ({
    usePathname: () => site.pathname,
    useSearchParams: () => new URLSearchParams(site.search),
}))

const MINUTE = 60_000
const UP_TO_DATE = 'Your Controller is up to date'
const FELL_BACK = /^The update didn’t work, so your Controller went back/
const WHY = 'Zigbee didn’t work on the new version.'

const OFFERED: OsStatus = {
    osVersion: '0.3.0',
    board: 'pi5',
    osRelease: {
        result: 'available',
        osVersion: '0.4.0',
        releaseNotes: '- Newer kernel',
    },
    updateWindow: { start: '03:00', end: '05:00', timezone: 'UTC' },
}

type HomeOptions = Partial<ConstructorParameters<typeof FakeController>[0]>

function home(options: HomeOptions = {}): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        role: 'owner',
        ...options,
    })
    controller.releaseStatus = {
        platformVersion: '2026.11.0',
        channel: 'stable',
        newerReleaseAvailable: false,
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
    }
    return controller
}

function osHome(
    os: Partial<OsStatus> = {},
    options: HomeOptions = {}
): FakeController {
    const controller = home(options)
    release(controller).os = { ...structuredClone(OFFERED), ...os }
    return controller
}

function release(controller: FakeController) {
    if (!controller.releaseStatus) throw new Error('No Release status')
    return controller.releaseStatus
}

function offerRelease(controller: FakeController): FakeController {
    release(controller).newerReleaseAvailable = true
    release(controller).availableRelease = {
        platformVersion: '2026.12.0',
        releaseNotes: '- Faster pairing',
    }
    return controller
}

function renderApp(controller: FakeController) {
    return renderWithController(
        <UpdateGate>
            <FallbackBanner />
            {site.pathname === '/settings' ? (
                <UpdatesSettings controllerId="lake" />
            ) : (
                <p>Rooms</p>
            )}
        </UpdateGate>,
        controller
    )
}

async function confirmInstall() {
    fireEvent.click(await screen.findByRole('button', { name: 'Install now' }))
    const dialog = screen.getByRole('alertdialog', {
        name: 'Install the update now?',
    })
    await act(async () => {
        fireEvent.click(
            within(dialog).getByRole('button', { name: 'Install now' })
        )
    })
}

function useFakeClock() {
    vi.useFakeTimers({
        toFake: [
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'Date',
        ],
        shouldAdvanceTime: true,
    })
}

async function pass(ms: number) {
    await act(() => vi.advanceTimersByTimeAsync(ms))
}

beforeEach(() => {
    localStorage.clear()
    site.channel = 'stable'
    site.pathname = '/settings'
    site.search = 'section=updates'
    site.leave.mockReset()
    window.history.replaceState(null, '', '/settings')
})

afterEach(() => {
    vi.useRealTimers()
})

describe('What waits', () => {
    it('says the Controller is up to date when nothing waits, and offers no install', async () => {
        renderApp(osHome({ osRelease: { result: 'noneToInstall' } }))

        expect(await screen.findByText(UP_TO_DATE)).toBeInTheDocument()
        expect(screen.getByText('2026.11.0')).toBeInTheDocument()
        expect(screen.getByText('nemuOS')).toBeInTheDocument()
        expect(screen.getByText('0.3.0')).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install now' })
        ).not.toBeInTheDocument()
    })

    it('says when the Controller restarts for an OS release that is ready', async () => {
        renderApp(osHome({ restartExpectedAt: '2999-01-01T03:00:00Z' }))

        expect(
            await screen.findByText('An update is waiting')
        ).toBeInTheDocument()
        expect(
            screen.getByText(
                /^The Controller restarts to update on .*Jan 1.* 3:00\sAM( \(Home time\))?\.$/
            )
        ).toBeInTheDocument()
    })

    it('hides nemuOS and its Update window on a Controller without nemuOS', async () => {
        renderApp(home())

        expect(await screen.findByText(UP_TO_DATE)).toBeInTheDocument()
        expect(screen.queryByText('nemuOS')).not.toBeInTheDocument()
        expect(screen.queryByText('Update window')).not.toBeInTheDocument()
    })

    it('shows a Member what waits without a button or the Update window', async () => {
        const controller = osHome(
            {
                lastUpdateResult: {
                    outcome: 'fellBack',
                    reason: { kind: 'unhealthy', service: 'zigbee' },
                    startedAt: '2026-01-01T03:00:00Z',
                    finishedAt: '2026-01-01T03:10:00Z',
                },
            },
            { role: 'member' }
        )
        release(controller).lastUpdateResult = {
            outcome: 'rolledBack',
            reason: 'healthCheckFailed',
        }
        renderApp(controller)

        expect(
            await screen.findByText('An update is waiting')
        ).toBeInTheDocument()
        expect(screen.getByText('2026.11.0')).toBeInTheDocument()
        expect(screen.getByText('0.3.0')).toBeInTheDocument()
        expect(screen.getByText(FELL_BACK)).toBeInTheDocument()
        expect(screen.getByText('Rolled back')).toBeInTheDocument()
        expect(screen.queryByText('Details')).not.toBeInTheDocument()
        expect(screen.queryByText(WHY)).not.toBeInTheDocument()
        expect(
            screen.queryByText('The new Release didn’t pass its health check.')
        ).not.toBeInTheDocument()
        expect(screen.queryByText('Update window')).not.toBeInTheDocument()
        expect(screen.queryByRole('button')).not.toBeInTheDocument()
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    })

    it('says an OS update that failed tries again, without the raw error', async () => {
        renderApp(
            osHome({
                lastUpdateResult: {
                    outcome: 'failed',
                    error: 'write /dev/nvme0n1p3: no space',
                    startedAt: '2026-01-01T03:00:00Z',
                    finishedAt: '2026-01-01T03:10:00Z',
                },
            })
        )

        expect(
            await screen.findByText(/^The last update didn’t go through\./)
        ).toBeInTheDocument()
        expect(screen.queryByText(/nvme0n1p3/)).not.toBeInTheDocument()
    })

    it('tells the Owner when the installed Release cannot be read', async () => {
        const controller = home()
        controller.releaseStatus = null
        renderApp(controller)

        expect(
            await screen.findByText('The Updater is unavailable')
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install now' })
        ).not.toBeInTheDocument()
    })
})

describe('Updates while the Controller can’t be reached', () => {
    it('keeps the last known versions with the controls off', async () => {
        const controller = offerRelease(osHome())
        release(controller).rollbackSnapshotAvailable = true
        renderWithController(
            <UpdateGate>
                <Reconnect />
                <UpdatesSettings controllerId="lake" />
            </UpdateGate>,
            controller
        )
        await screen.findByRole('button', { name: 'Install now' })
        await screen.findByRole('button', { name: 'Check' })

        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))
        await screen.findByRole('button', { name: 'Reconnect via offline' })

        expect(screen.getByText('0.3.0')).toBeInTheDocument()
        for (const name of ['Install now', 'Check', 'Canary', 'Roll back']) {
            expect(screen.getByRole('button', { name })).toBeDisabled()
        }
    })

    it('says where updates will appear when none were read', async () => {
        const controller = home()
        controller.goOffline()
        renderApp(controller)

        expect(
            await screen.findByText(
                'Updates appear here once it can be reached.'
            )
        ).toBeInTheDocument()
    })
})

describe('Install now', () => {
    it('asks first, with the release notes, and installs nothing when cancelled', async () => {
        const controller = osHome()
        renderApp(controller)

        fireEvent.click(
            await screen.findByRole('button', { name: 'Install now' })
        )
        const dialog = screen.getByRole('alertdialog')
        expect(within(dialog).getByText('- Newer kernel')).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
        expect(controller.osReleaseInstalls).toEqual([])
    })

    for (const { link, lanReachable } of [
        { link: 'lan', lanReachable: true },
        { link: 'relay', lanReachable: false },
    ]) {
        it(`follows an OS update over ${link} through the restart to its end, by itself`, async () => {
            useFakeClock()
            const controller = osHome({}, { lanReachable })
            controller.clientNetwork.homeNetwork = lanReachable
            renderApp(controller)

            await confirmInstall()
            await pass(UPDATE_POLL_MS)
            expect(controller.osReleaseInstalls).toEqual([link])
            expect(
                screen.getByRole('heading', {
                    name: 'Updating your Controller',
                })
            ).toBeInTheDocument()
            expect(
                screen.getByText('Step 1 of 4: Downloading')
            ).toBeInTheDocument()
            expect(screen.queryByText('Updates')).not.toBeInTheDocument()
            expect(
                screen.queryByText(/Controls are paused/)
            ).not.toBeInTheDocument()

            await pass(35_000)
            expect(
                screen.getByText('Step 3 of 4: Restarting')
            ).toBeInTheDocument()
            expect(
                screen.getByText(/The connection drops while it restarts/)
            ).toBeInTheDocument()
            expect(screen.queryByRole('button')).not.toBeInTheDocument()

            await pass(3 * MINUTE)
            expect(screen.getByText('Updates')).toBeInTheDocument()
            expect(screen.getByRole('status')).toHaveTextContent(UP_TO_DATE)
            expect(screen.getByText('0.4.0')).toBeInTheDocument()
            expect(
                screen.queryByRole('button', { name: 'Install now' })
            ).not.toBeInTheDocument()
        })
    }

    it('lets an Owner go back to Nemu while the update downloads', async () => {
        useFakeClock()
        const controller = osHome()
        renderApp(controller)
        await confirmInstall()
        await pass(UPDATE_POLL_MS)

        fireEvent.click(screen.getByRole('button', { name: 'Keep using Nemu' }))
        expect(
            screen.getByText(
                /^Downloading an update.* Your Home keeps working\.$/
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install now' })
        ).not.toBeInTheDocument()

        await pass(30_000)
        expect(screen.getByText('Step 3 of 4: Restarting')).toBeInTheDocument()
    })

    it('says an accepted install starts once the Controller is free', async () => {
        const controller = osHome()
        vi.spyOn(controller, 'startOsReleaseInstall').mockReturnValue({
            started: true,
        })
        renderApp(controller)
        await confirmInstall()

        expect(
            await screen.findByText(
                'The update starts as soon as the Controller is free.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install now' })
        ).not.toBeInTheDocument()
    })

    it('says in plain words why the Controller refused', async () => {
        const controller = osHome()
        controller.osReleaseInstallRefusal = 'backup_running'
        renderApp(controller)
        await confirmInstall()

        expect(
            await screen.findByText(
                'A Home backup is running. Try again after it.'
            )
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Install now' })
        ).toBeEnabled()
    })

    it('installs the Release it read first when an OS release waits too', async () => {
        const controller = offerRelease(osHome())
        renderApp(controller)
        expect(
            await screen.findByText('Updates are waiting')
        ).toBeInTheDocument()

        fireEvent.click(
            await screen.findByRole('button', { name: 'Install now' })
        )
        expect(screen.getByText('- Faster pairing')).toBeInTheDocument()
        expect(screen.queryByText('- Newer kernel')).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Install now' }))

        await waitFor(() =>
            expect(controller.releaseUpdates).toEqual([
                { type: 'install', via: 'lan', platformVersion: '2026.12.0' },
            ])
        )
        expect(controller.osReleaseInstalls).toEqual([])
    })
})

describe('An automatic OS update', () => {
    it('downloads without taking over the page', async () => {
        useFakeClock()
        const controller = osHome()
        controller.beginOsUpdate()
        controller.advanceOsUpdate('downloading', { done: 25, total: 100 })
        renderApp(controller)

        expect(
            await screen.findByText(
                'Downloading an update (25%). Your Home keeps working.'
            )
        ).toBeInTheDocument()
        await pass(2 * UPDATE_POLL_MS)
        expect(screen.getByText('Updates')).toBeInTheDocument()

        controller.advanceOsUpdate('stoppingServices')
        await pass(UPDATE_POLL_MS)
        expect(
            screen.getByRole('heading', { name: 'Updating your Controller' })
        ).toBeInTheDocument()
    })
})

function endsWith(ending: FakeOsUpdateEnding, options: HomeOptions = {}) {
    const controller = osHome({}, options)
    controller.playOsUpdate(ending)
    return controller
}

function confirmDismissal() {
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    const dialog = screen.getByRole('alertdialog', {
        name: 'Dismiss this notice?',
    })
    expect(screen.getByText(FELL_BACK)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }))
}

describe('An OS update that fell back', () => {
    it('tells an Owner in plain words on every page, until they dismiss it', async () => {
        useFakeClock()
        site.pathname = '/rooms'
        const controller = endsWith('fellBack')
        const first = renderApp(controller)
        await screen.findByText('Rooms')
        await pass(5 * MINUTE)

        const notice = screen.getByRole('status', { name: 'Last OS update' })
        expect(within(notice).getByText(FELL_BACK)).toBeVisible()
        expect(screen.getAllByRole('status')).toEqual([notice])
        expect(within(notice).getByText(WHY)).not.toBeVisible()
        fireEvent.click(within(notice).getByText('Details'))
        expect(within(notice).getByText(WHY)).toBeVisible()
        first.unmount()

        const second = renderApp(controller)
        await pass(UPDATE_POLL_MS)
        confirmDismissal()
        expect(screen.queryByText(FELL_BACK)).not.toBeInTheDocument()
        second.unmount()

        site.pathname = '/settings'
        renderApp(controller)
        await pass(UPDATE_POLL_MS)
        expect(screen.getByText('An update is waiting')).toBeInTheDocument()
        expect(screen.queryByText(FELL_BACK)).not.toBeInTheDocument()
    })

    it('shows it once on the settings page, in the Updates section', async () => {
        useFakeClock()
        const controller = endsWith('fellBack')
        renderApp(controller)
        await screen.findByText('Updates')
        await pass(5 * MINUTE)

        expect(screen.getAllByText(FELL_BACK)).toHaveLength(1)
        confirmDismissal()
        expect(screen.queryByText(FELL_BACK)).not.toBeInTheDocument()
    })

    it('keeps telling the Owner when a later check for updates fails', async () => {
        const controller = osHome({
            lastUpdateResult: {
                outcome: 'fellBack',
                startedAt: '2026-01-01T03:00:00Z',
                finishedAt: '2026-01-01T03:10:00Z',
            },
        })
        renderApp(controller)
        await screen.findByText(FELL_BACK)
        controller.releaseStatus = null
        const check = await screen.findByRole('button', { name: 'Check' })
        fireEvent.click(check)

        expect(
            await screen.findByText('The Updater is unavailable')
        ).toBeInTheDocument()
        expect(screen.getByText(FELL_BACK)).toBeInTheDocument()
    })

    it('stops telling the Owner once the next one downloads by itself', async () => {
        const controller = osHome({
            lastUpdateResult: {
                outcome: 'fellBack',
                startedAt: '2026-01-01T03:00:00Z',
                finishedAt: '2026-01-01T03:10:00Z',
            },
        })
        renderApp(controller)
        await screen.findByText(FELL_BACK)
        const os = release(controller).os
        if (!os) throw new Error('No nemuOS')
        os.lastUpdateResult = undefined
        controller.beginOsUpdate()
        const check = await screen.findByRole('button', { name: 'Check' })
        fireEvent.click(check)

        expect(
            await screen.findByText(/Downloading an update/)
        ).toBeInTheDocument()
        expect(screen.queryByText(FELL_BACK)).not.toBeInTheDocument()
    })

    it('tells how a later one ended that this browser did not follow', async () => {
        useFakeClock()
        const controller = endsWith('fellBack')
        renderApp(controller)
        await screen.findByText('Updates')
        await pass(5 * MINUTE)
        expect(screen.getByText(FELL_BACK)).toBeInTheDocument()

        const os = release(controller).os
        if (!os) throw new Error('No nemuOS')
        const now = new Date(Date.now() + MINUTE).toISOString()
        os.lastUpdateResult = {
            outcome: 'installed',
            startedAt: now,
            finishedAt: now,
        }
        fireEvent.click(screen.getByRole('button', { name: 'Check' }))
        await pass(1_000)
        expect(screen.queryByText(FELL_BACK)).not.toBeInTheDocument()
    })

    it('tells a Member once it ends, without the reason or a lasting notice', async () => {
        useFakeClock()
        site.pathname = '/rooms'
        renderApp(endsWith('fellBack', { role: 'member' }))
        await screen.findByText('Rooms')
        await pass(3 * MINUTE + 30_000)
        for (let s = 0; s < 30 && !screen.queryByRole('status'); s++) {
            await pass(1_000)
        }

        expect(screen.getByRole('status')).toHaveTextContent(FELL_BACK)
        expect(screen.queryByText('Details')).not.toBeInTheDocument()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()

        await pass(15_000)
        expect(screen.queryByText(FELL_BACK)).not.toBeInTheDocument()
    })
})

describe('A Controller that never comes back from an OS update', () => {
    it('keeps waiting until the limit, then says so and lets people keep using Nemu', async () => {
        useFakeClock()
        site.pathname = '/rooms'
        renderApp(endsWith('neverAnswers'))
        await screen.findByText('Rooms')
        const gone = 'Your Controller didn’t come back'

        await pass(OS_UPDATE_SILENCE_LIMIT_MS - MINUTE)
        expect(screen.getByText('Step 3 of 4: Restarting')).toBeInTheDocument()
        expect(screen.queryByText(gone)).not.toBeInTheDocument()

        await pass(3 * MINUTE)
        expect(screen.getByRole('heading', { name: gone })).toBeInTheDocument()
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Keep using Nemu' }))
        expect(screen.getByText('Rooms')).toBeInTheDocument()
        await pass(MINUTE)
        expect(screen.getByText('Rooms')).toBeInTheDocument()
    }, 20_000)
})

describe('The Update window', () => {
    const save = () => screen.getByRole('button', { name: 'Save' })

    it('saves a new window and keeps showing it while the status still says the old one', async () => {
        const user = userEvent.setup()
        const controller = osHome()
        const os = release(controller).os
        if (!os) throw new Error('No nemuOS')
        const old = os.updateWindow
        Object.defineProperty(os, 'updateWindow', {
            enumerable: true,
            get: () => old,
            set: () => {},
        })
        renderApp(controller)
        const start = await screen.findByRole('combobox', { name: 'Start' })
        expect(start).toHaveTextContent('3:00 AM')
        expect(save()).toBeDisabled()

        await chooseOption(user, start, '1:00 AM')
        await user.click(save())

        expect(await screen.findByText('Saved.')).toBeInTheDocument()
        expect(controller.updateWindow).toEqual({
            start: '01:00',
            end: '05:00',
        })
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Check' })).toBeEnabled()
        )
        expect(
            screen.getByRole('combobox', { name: 'Start' })
        ).toHaveTextContent('1:00 AM')
    })

    it('follows a change made elsewhere, also back to the window it replaced', async () => {
        const user = userEvent.setup()
        const controller = osHome()
        renderApp(controller)
        const start = () => screen.getByRole('combobox', { name: 'Start' })
        await chooseOption(
            user,
            await screen.findByRole('combobox', { name: 'Start' }),
            '1:00 AM'
        )
        await user.click(save())
        await screen.findByText('Saved.')
        const os = release(controller).os
        if (!os) throw new Error('No nemuOS')
        for (const [time, label] of [
            ['02:00', '2:00 AM'],
            ['03:00', '3:00 AM'],
        ] as const) {
            os.updateWindow = { ...os.updateWindow, start: time }
            const check = screen.getByRole('button', { name: 'Check' })
            await waitFor(() => expect(check).toBeEnabled())
            await user.click(check)
            await waitFor(() => expect(start()).toHaveTextContent(label))
        }
    })

    it('keeps a change made while it saves', async () => {
        const user = userEvent.setup()
        const controller = osHome()
        let answer = () => {}
        const answered = new Promise<void>((resolve) => {
            answer = resolve
        })
        const original = ControllerConnection.prototype.setUpdateWindow
        const held = vi
            .spyOn(ControllerConnection.prototype, 'setUpdateWindow')
            .mockImplementation(async function (
                this: ControllerConnection,
                window
            ) {
                await answered
                return original.call(this, window)
            })
        renderApp(controller)
        await chooseOption(
            user,
            await screen.findByRole('combobox', { name: 'Start' }),
            '1:00 AM'
        )
        await user.click(save())
        await chooseOption(
            user,
            screen.getByRole('combobox', { name: 'End' }),
            '6:00 AM'
        )
        await act(async () => answer())
        await waitFor(() => expect(controller.updateWindow.start).toBe('01:00'))

        expect(screen.getByRole('combobox', { name: 'End' })).toHaveTextContent(
            '6:00 AM'
        )
        await waitFor(() => expect(save()).toBeEnabled())
        held.mockRestore()
    })

    it('says why a window that is too short can’t be saved', async () => {
        const user = userEvent.setup()
        const controller = osHome()
        renderApp(controller)

        await chooseOption(
            user,
            await screen.findByRole('combobox', { name: 'End' }),
            '3:00 AM'
        )

        expect(
            screen.getByText('The Update window must last at least 1 hour.')
        ).toBeInTheDocument()
        expect(save()).toBeDisabled()
        expect(controller.updateWindow).toEqual({
            start: '03:00',
            end: '05:00',
        })
    })

    it('says why the Controller refused a window', async () => {
        const user = userEvent.setup()
        const controller = osHome()
        renderApp(controller)
        await chooseOption(
            user,
            await screen.findByRole('combobox', { name: 'End' }),
            '6:00 AM'
        )
        controller.role = 'member'
        await user.click(save())

        expect(
            await screen.findByText(
                'Only an Owner can change the Update window.'
            )
        ).toBeInTheDocument()
        expect(screen.getByRole('combobox', { name: 'End' })).toHaveTextContent(
            '6:00 AM'
        )
    })
})

describe('The Release channel, rollback and last Release update', () => {
    function holdReleaseCheck(controller: FakeController): () => void {
        let finish = () => {}
        controller.releaseCheck = new Promise((resolve) => {
            finish = resolve
        })
        return () => act(() => finish())
    }

    it('shows the Release channel and lets the Owner switch it before the update check finishes', async () => {
        const controller = offerRelease(home())
        const finishCheck = holdReleaseCheck(controller)
        renderApp(controller)

        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(screen.getByText('Checking for updates…')).toBeInTheDocument()
        expect(
            await screen.findByRole('button', { name: 'Stable', pressed: true })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Canary', pressed: false })
        ).toBeEnabled()
        expect(
            screen.queryByRole('button', { name: 'Install now' })
        ).not.toBeInTheDocument()

        finishCheck()

        expect(
            await screen.findByText('An update is waiting')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Install now' })
        ).toBeInTheDocument()
    })

    async function openCanaryWarning(): Promise<HTMLElement> {
        fireEvent.click(await screen.findByRole('button', { name: 'Canary' }))
        return screen.findByRole('alertdialog', {
            name: 'Switch to the Canary channel?',
        })
    }

    it('warns the Owner before switching the Home to Canary', async () => {
        const controller = home()
        renderApp(controller)

        await openCanaryWarning()

        expect(controller.releaseChannelSwitches).toEqual([])
    })

    it('keeps the Home on Stable when the Owner cancels the Canary warning', async () => {
        const controller = home()
        renderApp(controller)

        const warning = await openCanaryWarning()
        fireEvent.click(within(warning).getByRole('button', { name: 'Cancel' }))

        await waitFor(() =>
            expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
        )
        expect(controller.releaseChannelSwitches).toEqual([])
    })

    it('switches the Home to Canary once the Owner confirms the warning', async () => {
        const controller = home()
        renderApp(controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        await waitFor(() =>
            expect(controller.releaseChannelSwitches).toEqual([
                { channel: 'canary', via: 'lan' },
            ])
        )
        expect(
            await screen.findByRole('button', { name: 'Stable' })
        ).toBeEnabled()
    })

    it('hands the Home to the Canary dashboard once it switches to Canary', async () => {
        const controller = home()
        renderApp(controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        await waitFor(() =>
            expect(site.leave).toHaveBeenCalledWith(
                `https://canary.nemu.test/handoff?controller=lake&path=%2Fsettings`
            )
        )
    })

    it('hands the Home to the Canary dashboard without waiting for the update check', async () => {
        const controller = home()
        holdReleaseCheck(controller)
        renderApp(controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        await waitFor(() =>
            expect(site.leave).toHaveBeenCalledWith(
                `https://canary.nemu.test/handoff?controller=lake&path=%2Fsettings`
            )
        )
    })

    it('tells the Owner when the Home can’t register with the Canary cloud, and stays on Stable', async () => {
        const controller = home()
        controller.canaryConvexReachable = false
        renderApp(controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        expect(
            await screen.findByText(
                'The Home couldn’t register with the Canary cloud service, so it stays on Stable. Try again later.'
            )
        ).toBeInTheDocument()
        expect(controller.releaseChannelSwitches).toEqual([])
        expect(controller.releaseStatus?.channel).toBe('stable')
        expect(site.leave).not.toHaveBeenCalled()
    })

    it('goes back to the Stable dashboard once the Canary dashboard switches the Home to Stable', async () => {
        site.channel = 'canary'
        const controller = home()
        release(controller).channel = 'canary'
        renderApp(controller)

        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))

        await waitFor(() =>
            expect(site.leave).toHaveBeenCalledWith(
                `https://app.nemu.test/handoff?controller=lake&path=%2Fsettings`
            )
        )
    })

    it('stays when a switch leaves the Home on this dashboard’s channel', async () => {
        const controller = home()
        release(controller).channel = 'canary'
        renderApp(controller)

        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))

        await waitFor(() =>
            expect(controller.releaseChannelSwitches).toEqual([
                { channel: 'stable', via: 'lan' },
            ])
        )
        expect(site.leave).not.toHaveBeenCalled()
    })

    it('switches the Home back to Stable without a warning', async () => {
        const controller = home()
        release(controller).channel = 'canary'
        renderApp(controller)

        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))
        await waitFor(() =>
            expect(controller.releaseChannelSwitches).toEqual([
                { channel: 'stable', via: 'lan' },
            ])
        )
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })

    async function openRollbackWarning(trigger: string): Promise<HTMLElement> {
        fireEvent.click(await screen.findByRole('button', { name: trigger }))
        return screen.findByRole('alertdialog', {
            name: 'Roll back to the previous Release?',
        })
    }

    async function confirmRollback(trigger: string) {
        const warning = await openRollbackWarning(trigger)
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Roll back' })
        )
    }

    it('says what a rollback loses, and rolls back nothing when cancelled', async () => {
        const controller = home()
        release(controller).rollbackSnapshotAvailable = true
        const start = vi.spyOn(controller, 'startReleaseUpdate')
        renderApp(controller)

        const warning = await openRollbackWarning('Roll back')
        expect(
            within(warning).getByText(/Changes made since then are lost\./)
        ).toBeInTheDocument()
        fireEvent.click(within(warning).getByRole('button', { name: 'Cancel' }))

        await waitFor(() =>
            expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
        )
        expect(start).not.toHaveBeenCalled()
    })

    it('cannot confirm a rollback after the Controller is lost', async () => {
        const controller = home()
        release(controller).rollbackSnapshotAvailable = true
        const start = vi.spyOn(controller, 'startReleaseUpdate')
        renderWithController(
            <UpdateGate>
                <Reconnect />
                <UpdatesSettings controllerId="lake" />
            </UpdateGate>,
            controller
        )
        const warning = await openRollbackWarning('Roll back')
        const confirm = within(warning).getByRole('button', {
            name: 'Roll back',
        })
        expect(confirm).toBeEnabled()

        controller.goOffline()
        fireEvent.click(
            screen.getByRole('button', { name: /^Reconnect/, hidden: true })
        )
        await waitFor(() => expect(confirm).toBeDisabled())
        fireEvent.click(confirm)
        expect(start).not.toHaveBeenCalled()
    })

    it('rolls back once the Owner confirms', async () => {
        const controller = home()
        release(controller).rollbackSnapshotAvailable = true
        const start = vi.spyOn(controller, 'startReleaseUpdate')
        renderApp(controller)

        await confirmRollback('Roll back')

        await waitFor(() =>
            expect(start).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'rollback' })
            )
        )
    })

    it('explains Maintenance mode and turns the Release controls off', async () => {
        const controller = home()
        release(controller).maintenanceMode = true
        release(controller).rollbackSnapshotAvailable = true
        renderWithController(
            <UpdatesProvider dismissals={createMemoryAttentionDismissalStore()}>
                <UpdatesSettings controllerId="lake" />
            </UpdatesProvider>,
            controller
        )

        expect(await screen.findByText(MAINTENANCE_MODE)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Roll back' })).toBeDisabled()
        expect(screen.getByRole('button', { name: 'Canary' })).toBeDisabled()
    })

    it('asks before trying a stuck rollback again', async () => {
        const controller = home()
        release(controller).rollbackStuck = true
        const start = vi.spyOn(controller, 'startReleaseUpdate')
        renderApp(controller)

        await openRollbackWarning('Try again')

        expect(screen.getByText('The rollback is stuck')).toBeInTheDocument()
        expect(start).not.toHaveBeenCalled()
    })

    it('tells the Owner when the Controller does not start the Update', async () => {
        const controller = offerRelease(home())
        release(controller).rollbackSnapshotAvailable = true
        vi.spyOn(controller, 'startReleaseUpdate').mockReturnValue({
            started: false,
        })
        renderApp(controller)
        await confirmInstall()
        expect(
            await screen.findByText('The Controller did not start the update')
        ).toBeInTheDocument()
        await confirmRollback('Roll back')
        expect(
            await screen.findByText('The Controller did not start the rollback')
        ).toBeInTheDocument()
    })

    it('shows an Owner how the last Update ended, with the reason in plain words', async () => {
        const controller = home()
        release(controller).lastUpdateResult = {
            outcome: 'rolledBack',
            reason: 'healthCheckFailed',
        }
        renderApp(controller)

        expect(await screen.findByText('Rolled back')).toBeInTheDocument()
        expect(
            screen.getByText('The new Release didn’t pass its health check.')
        ).toBeInTheDocument()
    })
})
