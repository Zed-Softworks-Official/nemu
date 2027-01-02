import { FakeController } from '@nemu/controller/testing'
import type { SessionRole, UpdateStatusResponse } from '@nemu/protocol'
import { screen } from 'expo-router/testing-library'
import * as SecureStore from 'expo-secure-store'

import { createSecureUpdateMemoryStore } from '~/lib/secure-credential-store'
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

const RELEASE: UpdateStatusResponse = {
    platformVersion: '0.4.9',
    channel: 'stable',
    newerReleaseAvailable: true,
    availableRelease: { platformVersion: '0.4.10' },
    maintenanceMode: false,
    rollbackSnapshotAvailable: true,
    rollbackStuck: false,
}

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

    it('replaces the app for an Owner with the step, bar and target Release', async () => {
        const controller = lake('owner')
        await openApp(controller)

        expect(await screen.findByText('Installing an update')).toBeTruthy()
        expect(screen.queryByText('Home screen')).toBeNull()
        await pass()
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
        await openApp(controller)
        await screen.findByText('Installing an update')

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
        await openApp(controller)

        expect(await screen.findByText('Installing an update')).toBeTruthy()
        expect(screen.getByText('Step 1 of 3: Preparing')).toBeTruthy()
        expect(screen.queryByText(/0\.4\./)).toBeNull()

        controller.finishReleaseUpdate('installed')
        await pass()
        expect(screen.getByText('Updated')).toBeTruthy()
        expect(screen.queryByText(/0\.4\./)).toBeNull()
    })

    it('tells a rollback apart from an install', async () => {
        const controller = lake('owner', 'rollback')
        await openApp(controller)

        expect(
            await screen.findByText('Rolling back to the previous Release')
        ).toBeTruthy()
        await pass()
        expect(screen.getByText('Returning to Release 0.4.8')).toBeTruthy()
        expect(screen.getByText('Step 1 of 2: Rolling back')).toBeTruthy()

        controller.finishReleaseUpdate('rolledBack')
        await pass()
        expect(screen.getByText('Rolled back')).toBeTruthy()
    })

    it('says Restarting… instead of unreachable while the Controller is quiet', async () => {
        const controller = lake('owner')
        await openApp(controller)
        await screen.findByText('Installing an update')

        controller.updaterServing = false
        controller.restart()
        await pass(15_000)
        expect(screen.getByText('Restarting…')).toBeTruthy()
        expect(screen.getByText('Installing an update')).toBeTruthy()
        expect(screen.queryByText(/unreachable/i)).toBeNull()
        expect(screen.queryByText('Home screen')).toBeNull()
    })

    it('hands back to the unreachable UI after 45 minutes without an answer', async () => {
        const controller = lake('owner')
        await openApp(controller, '/system')
        await screen.findByText('Installing an update')

        controller.updaterServing = false
        controller.restart()
        await pass(44 * 60_000)
        expect(screen.getByText('Restarting…')).toBeTruthy()
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()

        await pass(2 * 60_000)
        expect(screen.queryByText('Installing an update')).toBeNull()
        expect(screen.getByText('Can’t reach the Controller')).toBeTruthy()
    })

    it('says a stuck rollback is being retried, without a bar', async () => {
        const controller = lake('member', 'rollback')
        await openApp(controller)
        await screen.findByText('Rolling back to the previous Release')

        controller.finishReleaseUpdate('rollbackStuck')
        await pass()
        expect(screen.getByText('The rollback is stuck')).toBeTruthy()
        expect(
            screen.getByText(
                'The Controller couldn’t finish rolling back and is retrying.'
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

        await openApp(controller)
        expect(await screen.findByText('Restarting…')).toBeTruthy()
        expect(screen.getByText('Installing an update')).toBeTruthy()
        expect(screen.queryByText('Home screen')).toBeNull()
    })
})

describe('the last Release Update in Settings', () => {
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
        await openApp(controller, '/settings')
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
            await screen.findByText('Last Release update: Rolled back.')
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
            await screen.findByText(
                'Last Release update: Installed Release 0.4.9.'
            )
        ).toBeTruthy()
    })

    it('shows a Member nothing about it', async () => {
        await openSettings(
            lake('member', { outcome: 'rolledBack', reason: 'recreateFailed' })
        )
        await pass()
        expect(screen.getByText('An update is waiting')).toBeTruthy()
        expect(screen.queryByText(/Last Release update/)).toBeNull()
    })

    it('says when the last rollback got stuck', async () => {
        await openSettings(lake('owner', { outcome: 'rollbackStuck' }))
        expect(
            await screen.findByText(
                'Last Release update: The rollback could not finish.'
            )
        ).toBeTruthy()
    })
})
