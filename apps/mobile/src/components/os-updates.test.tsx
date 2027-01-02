import { ControllerConnection } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import { UPDATE_NOTICE_MS } from '@nemu/controller/update-copy'
import type {
    OsStatus,
    SessionRole,
    UpdateStatusResponse,
} from '@nemu/protocol'
import {
    act,
    cleanup,
    fireEvent,
    screen,
    within,
} from 'expo-router/testing-library'
import * as SecureStore from 'expo-secure-store'
import { AppState } from 'react-native'

import { openApp, pass } from '~/test/updates-app'

jest.mock('react-native-drawer-layout', () => {
    const { createContext } = require('react')
    const { View } = require('react-native')
    return {
        Drawer: ({ children }: { children: React.ReactNode }) => (
            <View>{children}</View>
        ),
        DrawerProgressContext: createContext(undefined),
        useDrawerProgress: () => ({ value: 0 }),
    }
})

jest.mock('~/components/home-session', () => ({
    useHomeSession: () => ({
        activeHome: { controllerId: 'lake', name: 'Lake House' },
        clearPairing: () => {},
        switchHome: () => {},
        localLinkSearch: { kind: 'none' },
        typedAddress: null,
        setTypedAddress: () => {},
    }),
}))

const NOW = Date.parse('2026-01-01T12:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const UP_TO_DATE = 'Your Controller is up to date'
const INSTALLED = 'Your Controller is up to date.'
const WENT_BACK = /went back to the version it had\. Nothing was lost/
const REASON = 'Zigbee didn’t work on the new version.'
const RESTARTING = 'Step 3 of 4: Restarting'
const DID_NOT_COME_BACK = 'Your Controller didn’t come back'

const READY: Partial<OsStatus> = {
    update: {
        step: 'readyToRestart',
        stepProgress: { done: 0, total: 0 },
        startedAt: '2026-01-01T10:00:00Z',
        targetOsVersion: '0.4.0',
    },
    restartExpectedAt: '2026-01-02T02:00:00Z',
}

const FELL_BACK: NonNullable<OsStatus['lastUpdateResult']> = {
    outcome: 'fellBack',
    reason: { kind: 'unhealthy', service: 'zigbee' },
    startedAt: '2026-01-01T02:00:00Z',
    finishedAt: '2026-01-01T02:09:00Z',
    osVersion: '0.4.0',
}

const button = (name: string) => screen.getByRole('button', { name })
const press = (name: string) =>
    act(async () => {
        fireEvent.press(button(name))
    })
const isDisabled = (name: string) =>
    Boolean(button(name).props.accessibilityState?.disabled)

const appStateListeners = new Set<(state: 'active') => void>()

async function comeBackAfter(ms: number) {
    jest.setSystemTime(Date.now() + ms)
    await act(async () => {
        for (const listener of appStateListeners) listener('active')
    })
}

async function passWithoutUnreachable(ms: number) {
    for (let passed = 0; passed < ms; passed += 1_000) {
        await pass(1_000)
        expect(screen.queryByText(DID_NOT_COME_BACK)).toBeNull()
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
    }
}

beforeEach(() => {
    ;(SecureStore as unknown as { __reset: () => void }).__reset()
    jest.useFakeTimers({ now: NOW })
    appStateListeners.clear()
    jest.spyOn(AppState, 'addEventListener').mockImplementation(
        (_type, listener) => {
            appStateListeners.add(listener)
            return {
                remove: () => appStateListeners.delete(listener),
            } as ReturnType<typeof AppState.addEventListener>
        }
    )
})
afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
})

describe.each([
    ['LAN', 'lan', true],
    ['Relay', 'relay', false],
] as const)('OS updates over %s', (_label, via, atHome) => {
    function lake({
        role = 'owner',
        os = {},
        ...release
    }: Partial<Omit<UpdateStatusResponse, 'os'>> & {
        role?: SessionRole
        os?: Partial<OsStatus>
    } = {}): FakeController {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            role,
        })
        controller.clientNetwork.homeNetwork = atHome
        controller.releaseStatus = {
            platformVersion: '0.4.9',
            channel: 'stable',
            newerReleaseAvailable: false,
            maintenanceMode: false,
            rollbackSnapshotAvailable: false,
            rollbackStuck: false,
            ...release,
            os: {
                osVersion: '0.3.0',
                board: 'pi5',
                osRelease: {
                    result: 'available',
                    osVersion: '0.4.0',
                    releaseNotes: '- Newer kernel',
                },
                updateWindow: {
                    start: '03:00',
                    end: '05:00',
                    timezone: 'Europe/Berlin',
                },
                ...structuredClone(os),
            },
        }
        return controller
    }

    const nothingWaits = (role: SessionRole = 'owner') =>
        lake({ role, os: { osRelease: { result: 'noneToInstall' } } })

    async function installNow(controller: FakeController) {
        const rendered = await openApp(controller, '/settings')
        await press('Install now')
        expect(screen.getByText('Install the update now?')).toBeTruthy()
        expect(controller.osReleaseInstalls).toEqual([])
        await press('Install now')
        await pass(0)
        return rendered
    }

    it('shows both versions, and that nothing waits', async () => {
        await openApp(nothingWaits(), '/settings')
        expect(screen.getByText('0.4.9')).toBeTruthy()
        expect(screen.getByText('0.3.0')).toBeTruthy()
        expect(screen.getByText(UP_TO_DATE)).toBeTruthy()
        expect(screen.queryByText('Install now')).toBeNull()
    })

    it('says when the Controller restarts, in the Home timezone', async () => {
        await openApp(lake({ os: READY }), '/settings')
        expect(screen.getByText('An update is waiting')).toBeTruthy()
        expect(screen.getByText(/Fri, Jan 2.*3:00/)).toBeTruthy()
        expect(screen.getByText(/Home timezone, Europe\/Berlin/)).toBeTruthy()
        expect(button('Install now')).toBeTruthy()
    })

    it('installs the Release first when both wait', async () => {
        const controller = lake({
            os: READY,
            newerReleaseAvailable: true,
            availableRelease: {
                platformVersion: '0.4.10',
                releaseNotes: '- Faster pairing',
            },
        })
        await openApp(controller, '/settings')
        expect(screen.getByText('Updates are waiting')).toBeTruthy()
        expect(screen.getAllByText('Install now')).toHaveLength(1)
        await press('Install now')
        expect(screen.getByText('What’s new in Release 0.4.10')).toBeTruthy()
        await press('Install now')
        expect(controller.releaseUpdates).toEqual([
            { type: 'install', via, platformVersion: '0.4.10' },
        ])
        expect(controller.osReleaseInstalls).toEqual([])
    })

    it('goes from Install now through the restart to up to date', async () => {
        const controller = lake()
        const rendered = await installNow(controller)
        expect(controller.osReleaseInstalls).toEqual([via])

        expect(screen.getByText('Updating your Controller')).toBeTruthy()
        expect(screen.getByText('Step 1 of 4: Downloading')).toBeTruthy()
        expect(screen.queryByText(/Controls are paused/)).toBeNull()

        controller.advanceOsUpdate('downloading', { done: 42, total: 100 })
        await pass()
        expect(screen.getByText('42%')).toBeTruthy()
        expect(
            screen.getByRole('progressbar').props.accessibilityValue
        ).toEqual({ min: 0, max: 100, now: 42 })

        await pass(20_000)
        expect(screen.getByText(RESTARTING)).toBeTruthy()
        expect(screen.queryByRole('progressbar')).toBeNull()
        expect(screen.queryAllByRole('button')).toEqual([])

        await passWithoutUnreachable(2 * MINUTE + 10_000)
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(screen.getAllByText(UP_TO_DATE)).toHaveLength(1)
        expect(screen.getByText('0.4.0')).toBeTruthy()
        expect(screen.queryByText('Install now')).toBeNull()
    })

    it('gives a short notice on other screens when it is installed', async () => {
        const controller = lake({ os: READY })
        await openApp(controller)
        controller.playOsUpdate('installed')
        await pass(11_000)
        await comeBackAfter(0)
        await pass(9_000)
        expect(screen.getByText(RESTARTING)).toBeTruthy()

        await pass(2 * MINUTE + 5_000)
        expect(screen.getByText('Home screen')).toBeTruthy()
        expect(screen.getByText(INSTALLED)).toBeTruthy()
        await pass(UPDATE_NOTICE_MS)
        expect(screen.queryByText(INSTALLED)).toBeNull()
    })

    it('closes the installed notice when it is dismissed', async () => {
        const controller = lake({ os: READY })
        await openApp(controller)
        controller.playOsUpdate('installed')
        await pass(11_000)
        await comeBackAfter(0)
        await pass(9_000)
        await pass(2 * MINUTE + 5_000)
        expect(screen.getByText(INSTALLED)).toBeTruthy()
        await act(async () => {
            fireEvent.press(screen.getByText('Dismiss'))
        })
        expect(screen.queryByText(INSTALLED)).toBeNull()
    })

    it('says the update starts later while the Controller is busy', async () => {
        const controller = lake({ os: READY })
        controller.startOsReleaseInstall = () => ({ started: true })
        const rendered = await installNow(controller)

        expect(rendered.getSegments().at(-1)).toBe('settings')
        const accepted = 'The update starts as soon as the Controller is free.'
        expect(screen.getByText(accepted)).toBeTruthy()
        expect(screen.queryByText('Install now')).toBeNull()
        await pass(MINUTE)
        expect(screen.getByText(accepted)).toBeTruthy()

        controller.playOsUpdate('installed')
        await pass(15_000)
        expect(screen.getByText(RESTARTING)).toBeTruthy()
        await pass(3 * MINUTE)
        expect(screen.queryByText(accepted)).toBeNull()
        expect(screen.getByText(UP_TO_DATE)).toBeTruthy()
    })

    it('says in plain words why an install is refused, and starts nothing', async () => {
        const controller = lake()
        controller.osReleaseInstallRefusal = 'backup_running'
        const rendered = await installNow(controller)
        expect(
            screen.getByText('A Home backup is running. Try again after it.')
        ).toBeTruthy()
        expect(rendered.getSegments().at(-1)).toBe('update')
        expect(isDisabled('Install now')).toBe(false)
    })

    it('tells an Owner that it went back, with the reason under Details', async () => {
        const controller = lake()
        controller.osUpdateEnding = 'fellBack'
        await installNow(controller)
        await passWithoutUnreachable(4 * MINUTE)

        expect(screen.getAllByText(WENT_BACK)).toHaveLength(1)
        expect(screen.queryByText(REASON)).toBeNull()
        await press('Details')
        expect(screen.getByText(REASON)).toBeTruthy()
        await press('Dismiss')
        await press('Dismiss')
        expect(screen.queryByText(WENT_BACK)).toBeNull()
    })

    it('shows the fallback on the next open, and never again once dismissed', async () => {
        const controller = lake({ os: { lastUpdateResult: FELL_BACK } })
        await openApp(controller)
        expect(screen.getByText('Home screen')).toBeTruthy()
        expect(screen.getByText(WENT_BACK)).toBeTruthy()
        await pass(HOUR)
        expect(screen.getByText(WENT_BACK)).toBeTruthy()

        await cleanup()
        await openApp(controller)
        expect(screen.getByText(WENT_BACK)).toBeTruthy()
        await press('Dismiss')
        await press('Dismiss')
        expect(screen.queryByText(WENT_BACK)).toBeNull()

        for (const url of ['/', '/settings']) {
            await cleanup()
            await openApp(controller, url)
            await pass()
            expect(screen.queryByText(WENT_BACK)).toBeNull()
        }
    })

    it('asks before it dismisses the fallback for good', async () => {
        await openApp(
            lake({ os: { lastUpdateResult: FELL_BACK } }),
            '/settings'
        )
        await press('Dismiss')
        expect(screen.getByText('Dismiss this notice?')).toBeTruthy()
        expect(
            screen.getByText('This notice won’t come back on this phone.')
        ).toBeTruthy()

        await press('Cancel')
        expect(screen.getByText(WENT_BACK)).toBeTruthy()
    })

    it('shows the fallback once on the Settings screen', async () => {
        await openApp(
            lake({ os: { lastUpdateResult: FELL_BACK } }),
            '/settings'
        )
        expect(screen.getAllByText(WENT_BACK)).toHaveLength(1)
        expect(screen.getAllByText('Dismiss')).toHaveLength(1)
    })

    it('shows a fallback that happened while the app was away', async () => {
        const controller = lake({ os: READY })
        await openApp(controller)
        controller.finishOsUpdate({ outcome: 'fellBack' })
        await comeBackAfter(8 * HOUR)
        await pass(1_000)
        expect(screen.getByText(WENT_BACK)).toBeTruthy()
    })

    it('says a failed update is tried again, without the raw error', async () => {
        const error = 'rauc: slot write failed'
        await openApp(
            lake({
                os: {
                    lastUpdateResult: {
                        outcome: 'failed',
                        error,
                        startedAt: FELL_BACK.startedAt,
                        finishedAt: FELL_BACK.finishedAt,
                    },
                },
            }),
            '/settings'
        )
        expect(screen.getByText(/didn’t go through/)).toBeTruthy()
        expect(screen.queryByText(error)).toBeNull()
        expect(screen.queryByText('Dismiss')).toBeNull()
    })

    it('waits 30 minutes for a Controller that never returns, then lets go', async () => {
        const controller = lake()
        controller.osUpdateEnding = 'neverAnswers'
        const rendered = await installNow(controller)
        await pass(MINUTE)
        await passWithoutUnreachable(28 * MINUTE)
        expect(screen.getByText(RESTARTING)).toBeTruthy()

        await pass(3 * MINUTE)
        expect(screen.getByText(DID_NOT_COME_BACK)).toBeTruthy()
        await press('Keep using Nemu')
        await pass(MINUTE)
        expect(screen.queryByText(DID_NOT_COME_BACK)).toBeNull()
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(screen.getByText('Can’t reach the Controller')).toBeTruthy()
        expect(screen.queryByText('An update is waiting')).toBeNull()

        controller.finishOsUpdate({ outcome: 'installed' })
        await pass(30_000)
        expect(screen.getByText(UP_TO_DATE)).toBeTruthy()
    })

    it('lets an Owner keep using Nemu while it downloads', async () => {
        const controller = lake()
        await installNow(controller)
        await pass()
        await press('Keep using Nemu')
        expect(screen.getByText('Updates')).toBeTruthy()
        expect(screen.getByText(/^Downloading an update/)).toBeTruthy()
        expect(screen.queryByText('Install now')).toBeNull()
        await pass(20_000)
        expect(screen.getByText(/Step 3 of 4/)).toBeTruthy()
    })

    it('goes back to Settings when the update starts behind the open sheet', async () => {
        const controller = lake({ os: READY })
        const rendered = await openApp(controller, '/settings')
        await press('Install now')
        expect(rendered.getSegments().at(-1)).toBe('update')

        controller.playOsUpdate('installed')
        await pass(11_000)
        await comeBackAfter(0)
        await pass(9_000)
        expect(screen.getByText(RESTARTING)).toBeTruthy()
        await pass(2 * MINUTE + 5_000)
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(screen.getByText(UP_TO_DATE)).toBeTruthy()
    })

    it('keeps the app open during an automatic download', async () => {
        const controller = lake()
        controller.beginOsUpdate()
        await openApp(controller)
        expect(screen.getByText('Home screen')).toBeTruthy()
        controller.advanceOsUpdate('writing', { done: 10, total: 100 })
        await pass()
        expect(screen.getByText('Home screen')).toBeTruthy()

        controller.advanceOsUpdate('restarting')
        await pass()
        expect(screen.queryByText('Home screen')).toBeNull()
        expect(screen.getByText(RESTARTING)).toBeTruthy()
    })

    it('says in Settings that an automatic download runs', async () => {
        const controller = lake()
        controller.beginOsUpdate()
        controller.advanceOsUpdate('downloading', { done: 25, total: 100 })
        await openApp(controller, '/settings')
        expect(
            screen.getByText(
                'Downloading an update (25%). Your Home keeps working.'
            )
        ).toBeTruthy()
        expect(screen.queryByText('An update is waiting')).toBeNull()
    })

    it('shows a Member the same states with nothing to press', async () => {
        const controller = lake({
            role: 'member',
            os: { ...READY, lastUpdateResult: FELL_BACK },
            rollbackSnapshotAvailable: true,
        })
        await openApp(controller, '/settings')
        expect(screen.getByText('0.4.9')).toBeTruthy()
        expect(screen.getByText('0.3.0')).toBeTruthy()
        expect(screen.getByText(/Fri, Jan 2.*3:00/)).toBeTruthy()
        expect(screen.getByText(WENT_BACK)).toBeTruthy()
        for (const control of [
            'Install now',
            'Details',
            'Dismiss',
            'Update window',
            'Roll back',
            'Release channel',
        ]) {
            expect(screen.queryByText(control)).toBeNull()
        }

        await cleanup()
        await openApp(controller)
        expect(screen.queryByText(WENT_BACK)).toBeNull()

        controller.playOsUpdate('fellBack')
        await pass(11_000)
        await comeBackAfter(0)
        await pass(9_000)
        expect(screen.getByText(RESTARTING)).toBeTruthy()
        expect(screen.queryAllByRole('button')).toEqual([])
        await pass(3 * MINUTE + 15_000)
        expect(screen.getByText('Home screen')).toBeTruthy()
        expect(screen.getByText(WENT_BACK)).toBeTruthy()
        expect(screen.queryByText('Details')).toBeNull()
    })

    const HOURS_LATER = [
        ['installed', { outcome: 'installed' }, UP_TO_DATE, INSTALLED],
        [
            'fell back',
            { outcome: 'fellBack', reason: FELL_BACK.reason },
            WENT_BACK,
            WENT_BACK,
        ],
    ] as const

    async function leaveDuringTheRestart(controller: FakeController) {
        controller.osUpdateEnding = 'neverAnswers'
        await installNow(controller)
        await pass(MINUTE)
        expect(screen.getByText(RESTARTING)).toBeTruthy()
    }

    it.each(
        HOURS_LATER
    )('shows the result after hours in the background: %s', async (_ended, ended, words) => {
        const controller = lake()
        await leaveDuringTheRestart(controller)
        controller.finishOsUpdate(ended)
        await comeBackAfter(8 * HOUR)
        await passWithoutUnreachable(30_000)
        expect(screen.getByText(words)).toBeTruthy()
    })

    it.each(
        HOURS_LATER
    )('shows the result when the app starts again hours later: %s', async (_ended, ended, _inSettings, words) => {
        const controller = lake()
        await leaveDuringTheRestart(controller)
        await cleanup()
        controller.finishOsUpdate(ended)
        jest.setSystemTime(Date.now() + 8 * HOUR)
        await openApp(controller)
        expect(screen.queryByText(DID_NOT_COME_BACK)).toBeNull()
        await passWithoutUnreachable(5_000)
        expect(screen.getByText(words)).toBeTruthy()
    })

    it('follows the restart when the phone changes network', async () => {
        const controller = lake()
        await installNow(controller)
        await pass(MINUTE)
        expect(screen.getByText(RESTARTING)).toBeTruthy()

        controller.clientNetwork.homeNetwork = !atHome
        await passWithoutUnreachable(2 * MINUTE)
        expect(screen.getByText(UP_TO_DATE)).toBeTruthy()
        expect(screen.getByText('0.4.0')).toBeTruthy()
    })

    describe('the Update window', () => {
        const pick = (label: 'Start' | 'End', time: RegExp) =>
            act(async () => {
                fireEvent.press(
                    within(screen.getByLabelText(label)).getByRole('button', {
                        name: time,
                    })
                )
            })
        const picked = (label: 'Start' | 'End') =>
            within(screen.getByLabelText(label)).getByRole('button', {
                selected: true,
            }).props.accessibilityLabel

        function keepStatusBehind(controller: FakeController): () => void {
            const os = controller.releaseStatus?.os
            if (!os) throw new Error('not nemuOS')
            let reported = os.updateWindow
            let latest = reported
            Object.defineProperty(os, 'updateWindow', {
                enumerable: true,
                get: () => reported,
                set: (window) => {
                    latest = window
                },
            })
            return () => {
                reported = latest
            }
        }

        it('saves a new window, and a Status that is behind doesn’t undo it', async () => {
            const controller = nothingWaits()
            keepStatusBehind(controller)
            await openApp(controller, '/settings')
            expect(picked('Start')).toMatch(/^3:00.AM$/)
            expect(isDisabled('Save Update window')).toBe(true)

            await pick('Start', /^11:00.PM$/)
            await pick('End', /^1:00.AM$/)
            expect(controller.updateWindow.start).toBe('03:00')
            await press('Save Update window')
            expect(controller.updateWindow).toEqual({
                start: '23:00',
                end: '01:00',
            })

            await comeBackAfter(0)
            await pass()
            expect(picked('Start')).toMatch(/^11:00.PM$/)
            expect(picked('End')).toMatch(/^1:00.AM$/)

            await cleanup()
            await openApp(controller, '/settings')
            expect(picked('Start')).toMatch(/^11:00.PM$/)
        })

        it('reads the restart time again once the Status follows the save', async () => {
            const controller = lake()
            const catchUp = keepStatusBehind(controller)
            await openApp(controller, '/settings')
            await pick('End', /^6:00.AM$/)
            await press('Save Update window')
            expect(screen.getByText(/3:00.AM to 5:00.AM/)).toBeTruthy()
            await pass(30_000)
            catchUp()
            await pass(10_000)
            expect(screen.getByText(/3:00.AM to 6:00.AM/)).toBeTruthy()
        })

        it('follows a change made on another device', async () => {
            const controller = nothingWaits()
            await openApp(controller, '/settings')
            const os = controller.releaseStatus?.os
            if (!os) throw new Error('not nemuOS')
            os.updateWindow = { ...os.updateWindow, start: '01:00' }
            await comeBackAfter(0)
            await pass()
            expect(picked('Start')).toMatch(/^1:00.AM$/)
        })

        it('keeps the saved window when the first read answers late', async () => {
            const controller = nothingWaits()
            let answer = (_: { start: string; end: string }) => {}
            const read = jest
                .spyOn(ControllerConnection.prototype, 'getUpdateWindow')
                .mockReturnValue(
                    new Promise((resolve) => {
                        answer = resolve
                    })
                )
            await openApp(controller, '/settings')
            await pick('End', /^6:00.AM$/)
            await press('Save Update window')
            await act(async () => answer({ start: '03:00', end: '05:00' }))
            expect(picked('End')).toMatch(/^6:00.AM$/)
            read.mockRestore()
        })

        it('won’t save a window without a length, and says why', async () => {
            const controller = nothingWaits()
            await openApp(controller, '/settings')
            await pick('End', /^3:00.AM$/)
            expect(
                screen.getByText('The Update window must last at least 1 hour.')
            ).toBeTruthy()
            expect(isDisabled('Save Update window')).toBe(true)
            await press('Save Update window')
            expect(controller.updateWindow.end).toBe('05:00')
        })

        it('says why the Controller refused it', async () => {
            const controller = nothingWaits()
            await openApp(controller, '/settings')
            await pick('End', /^6:00.AM$/)
            controller.role = 'member'
            await press('Save Update window')
            expect(
                screen.getByText('Only an Owner can change the Update window.')
            ).toBeTruthy()
            expect(picked('End')).toMatch(/^6:00.AM$/)
        })
    })

    it('leaves out nemuOS on other Controllers', async () => {
        const controller = lake()
        if (controller.releaseStatus) controller.releaseStatus.os = undefined
        await openApp(controller, '/settings')
        expect(screen.getByText(UP_TO_DATE)).toBeTruthy()
        expect(screen.queryByText('nemuOS')).toBeNull()
        expect(screen.queryByText('Update window')).toBeNull()
    })
})
