import { ControllerProvider, type UpdateMemoryStore } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type { SessionRole, UpdateStatusResponse } from '@nemu/protocol'
import { Slot } from 'expo-router'
import { act, renderRouter, screen } from 'expo-router/testing-library'
import * as SecureStore from 'expo-secure-store'
import { Text } from 'react-native'

import { createSecureUpdateMemoryStore } from '~/lib/secure-credential-store'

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
    }),
}))

const RELEASE: UpdateStatusResponse = {
    platformVersion: '0.4.9',
    channel: 'stable',
    newerReleaseAvailable: true,
    availableRelease: { platformVersion: '0.4.10' },
    maintenanceMode: false,
    rollbackSnapshotAvailable: true,
    rollbackStuck: false,
}

const TABS = '../app/(app)/(tabs)/(home,devices,energy)'

function routes(controller: FakeController, store: UpdateMemoryStore) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    const connectors = fakeControllerConnectors(controller)
    return {
        _layout: () => (
            <ControllerProvider
                accessClientKeyStore={accessClientKeyStore}
                connectors={connectors}
                controllerId={controller.controllerId}
                updateMemoryStore={store}
            >
                <Slot />
            </ControllerProvider>
        ),
        '(app)/_layout': require('../app/(app)/_layout'),
        '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
        '(app)/(tabs)/(home,devices,energy)/_layout': require(
            `${TABS}/_layout`
        ),
        '(app)/(tabs)/(home)/index': () => <Text>Home screen</Text>,
        '(app)/(tabs)/(devices)/devices': () => null,
        '(app)/(tabs)/(energy)/energy': () => null,
        '(app)/(tabs)/(home,devices,energy)/settings': require(
            `${TABS}/settings`
        ),
        '(app)/(tabs)/(home,devices,energy)/system': require(`${TABS}/system`),
    }
}

const pass = (ms = 5_000) =>
    act(async () => {
        await jest.advanceTimersByTimeAsync(ms)
    })

beforeEach(() => {
    ;(SecureStore as unknown as { __reset: () => void }).__reset()
    jest.useFakeTimers()
})
afterEach(() => jest.useRealTimers())

describe.each([
    ['LAN', true],
    ['Relay', false],
] as const)('the Updating page over %s', (_label, lanReachable) => {
    function lake(
        role: SessionRole,
        kind: 'install' | 'rollback' = 'install'
    ): FakeController {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            lanReachable,
            role: 'owner',
        })
        controller.releaseStatus = structuredClone(RELEASE)
        controller.previousPlatformVersion = '0.4.8'
        controller.startReleaseUpdate({
            type: kind,
            via: 'lan',
            platformVersion: kind === 'install' ? '0.4.10' : undefined,
        })
        controller.role = role
        return controller
    }

    async function open(
        controller: FakeController,
        {
            url = '/',
            store = createSecureUpdateMemoryStore('account'),
        }: { url?: string; store?: UpdateMemoryStore } = {}
    ) {
        const rendered = await renderRouter(routes(controller, store), {
            initialUrl: url,
        })
        await pass(0)
        return rendered
    }

    it('replaces the app for an Owner with the step, bar and target Release', async () => {
        const controller = lake('owner')
        await open(controller)

        expect(await screen.findByText('Updating Lake House')).toBeTruthy()
        expect(screen.queryByText('Home screen')).toBeNull()
        expect(screen.getByText('Installing Release 0.4.10')).toBeTruthy()
        expect(screen.getByText('Step 1 of 3: Preparing')).toBeTruthy()
        expect(
            screen.getByText('Controls are paused until the update finishes.')
        ).toBeTruthy()
        expect(screen.queryAllByRole('button')).toEqual([])

        controller.advanceUpdate('checkingHealth', { done: 12, total: 60 })
        await pass()
        expect(screen.getByText('Step 3 of 3: Checking health')).toBeTruthy()
        expect(screen.getByText('12 of 60 seconds healthy')).toBeTruthy()
        expect(
            screen.getByRole('progressbar').props.accessibilityValue
        ).toEqual({ min: 0, max: 60, now: 12 })
    })

    it('hands back to the app with a short notice when the install ends', async () => {
        const controller = lake('owner')
        await open(controller)
        await screen.findByText('Updating Lake House')

        controller.finishReleaseUpdate('installed')
        await pass()
        expect(screen.getByText('Home screen')).toBeTruthy()
        expect(screen.getByText('Updated to 0.4.10')).toBeTruthy()

        await pass(10_000)
        expect(screen.queryByText('Updated to 0.4.10')).toBeNull()
        expect(screen.getByText('Home screen')).toBeTruthy()
    })

    it('shows a Member no Platform versions', async () => {
        const controller = lake('member')
        await open(controller)

        expect(await screen.findByText('Updating Lake House')).toBeTruthy()
        expect(screen.getByText('Step 1 of 3: Preparing')).toBeTruthy()
        expect(screen.queryByText(/0\.4\./)).toBeNull()

        controller.finishReleaseUpdate('installed')
        await pass()
        expect(screen.getByText('Updated')).toBeTruthy()
        expect(screen.queryByText(/0\.4\./)).toBeNull()
    })

    it('tells a rollback apart from an install', async () => {
        const controller = lake('owner', 'rollback')
        await open(controller)

        expect(await screen.findByText('Rolling back Lake House')).toBeTruthy()
        expect(screen.getByText('Returning to Release 0.4.8')).toBeTruthy()
        expect(screen.getByText('Step 1 of 2: Rolling back')).toBeTruthy()

        controller.finishReleaseUpdate('rolledBack')
        await pass()
        expect(screen.getByText('Rolled back')).toBeTruthy()
    })

    it('says Restarting… instead of unreachable while the Controller is quiet', async () => {
        const controller = lake('owner')
        await open(controller)
        await screen.findByText('Updating Lake House')

        controller.updaterServing = false
        controller.restart()
        await pass(15_000)
        expect(screen.getByText('Restarting…')).toBeTruthy()
        expect(screen.getByText('Updating Lake House')).toBeTruthy()
        expect(screen.queryByText(/unreachable/i)).toBeNull()
        expect(screen.queryByText('Home screen')).toBeNull()
    })

    it('hands back to the unreachable UI after 45 minutes without an answer', async () => {
        const controller = lake('owner')
        await open(controller, { url: '/system' })
        await screen.findByText('Updating Lake House')

        controller.updaterServing = false
        controller.restart()
        await pass(44 * 60_000)
        expect(screen.getByText('Restarting…')).toBeTruthy()
        expect(screen.queryByText('Controller unreachable')).toBeNull()

        await pass(2 * 60_000)
        expect(screen.queryByText('Updating Lake House')).toBeNull()
        expect(screen.getByText('Controller unreachable')).toBeTruthy()
    })

    it('says a stuck rollback is being retried, without a bar', async () => {
        const controller = lake('member', 'rollback')
        await open(controller)
        await screen.findByText('Rolling back Lake House')

        controller.finishReleaseUpdate('rollbackStuck')
        await pass()
        expect(screen.getByText('A rollback is stuck')).toBeTruthy()
        expect(
            screen.getByText(
                'The rollback could not finish. The Controller keeps retrying it.'
            )
        ).toBeTruthy()
        expect(screen.queryByRole('progressbar')).toBeNull()
        expect(screen.queryAllByRole('button')).toEqual([])
    })

    it('is back after the app restarts while the Controller is quiet', async () => {
        const controller = lake('owner')
        await createSecureUpdateMemoryStore('account').save('lake', {
            kind: 'install',
            heardAt: Date.now(),
        })
        controller.updaterServing = false
        controller.restart()

        await open(controller, {
            store: createSecureUpdateMemoryStore('account'),
        })
        expect(await screen.findByText('Restarting…')).toBeTruthy()
        expect(screen.getByText('Updating Lake House')).toBeTruthy()
        expect(screen.queryByText('Home screen')).toBeNull()
    })
})

describe('during an OS update', () => {
    it('keeps the app open and remembers the OS update for the next launch', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            role: 'owner',
        })
        controller.releaseStatus = {
            ...structuredClone(RELEASE),
            os: {
                osVersion: '0.3.0',
                board: 'pi5',
                osRelease: {
                    result: 'available',
                    osVersion: '0.4.0',
                    releaseNotes: null,
                },
                updateWindow: { start: '03:00', end: '05:00', timezone: 'UTC' },
            },
        }
        controller.beginOsUpdate()
        const store = createSecureUpdateMemoryStore('account')
        await renderRouter(routes(controller, store), { initialUrl: '/' })
        await pass(0)

        expect(await screen.findByText('Home screen')).toBeTruthy()
        expect(
            await createSecureUpdateMemoryStore('account').load('lake')
        ).toMatchObject({ kind: 'osUpdate', lastStep: 'downloading' })

        controller.advanceOsUpdate('restarting')
        await pass()
        expect(
            await createSecureUpdateMemoryStore('account').load('lake')
        ).toMatchObject({ kind: 'osUpdate', lastStep: 'restarting' })

        controller.updaterServing = false
        controller.restart()
        await pass(10_000)
        expect(screen.getByText('Home screen')).toBeTruthy()
    })
})

describe('the last Update result in Release settings', () => {
    function lake(
        role: SessionRole,
        lastUpdateResult: UpdateStatusResponse['lastUpdateResult']
    ): FakeController {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            role,
        })
        controller.releaseStatus = {
            ...structuredClone(RELEASE),
            lastUpdateResult,
        }
        return controller
    }

    async function openSettings(controller: FakeController) {
        await renderRouter(
            routes(controller, createSecureUpdateMemoryStore('account')),
            { initialUrl: '/settings' }
        )
        await screen.findByText('0.4.9')
    }

    it('shows an Owner the outcome with its version or reason', async () => {
        await openSettings(
            lake('owner', {
                outcome: 'rolledBack',
                reason: 'healthCheckFailed',
            })
        )
        expect(
            await screen.findByText('Last update: Rolled back.')
        ).toBeTruthy()
        expect(
            screen.getByText('The new Release didn’t pass its health check.')
        ).toBeTruthy()
    })

    it('shows an Owner the installed Release', async () => {
        await openSettings(
            lake('owner', { outcome: 'installed', platformVersion: '0.4.9' })
        )
        expect(
            await screen.findByText('Last update: Installed Release 0.4.9.')
        ).toBeTruthy()
    })

    it('shows a Member the outcome only', async () => {
        await openSettings(
            lake('member', { outcome: 'rolledBack', reason: 'recreateFailed' })
        )
        expect(
            await screen.findByText('Last update: Rolled back.')
        ).toBeTruthy()
        expect(screen.queryByText(/because/)).toBeNull()
    })

    it('says when the last rollback got stuck', async () => {
        await openSettings(lake('member', { outcome: 'rollbackStuck' }))
        expect(
            await screen.findByText(
                'Last update: The rollback could not finish.'
            )
        ).toBeTruthy()
    })
})
