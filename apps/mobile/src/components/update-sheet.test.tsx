import { useController } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { SessionRole, UpdateStatusResponse } from '@nemu/protocol'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
} from 'expo-router/testing-library'
import * as SecureStore from 'expo-secure-store'
import { useEffect } from 'react'

import { pass, updatesRoutes } from '~/test/updates-app'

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

const NEWER: UpdateStatusResponse = {
    platformVersion: '0.4.9',
    channel: 'stable',
    newerReleaseAvailable: true,
    availableRelease: {
        platformVersion: '0.4.10',
        releaseNotes: '- Faster pairing',
    },
    maintenanceMode: false,
    rollbackSnapshotAvailable: true,
    rollbackStuck: false,
}

let reprobe: () => Promise<void>

function CaptureReprobe() {
    const controller = useController()
    useEffect(() => {
        reprobe = controller.reprobe
    }, [controller])
    return null
}

const routes = (controller: FakeController) =>
    updatesRoutes(controller, <CaptureReprobe />)

const button = (name: string) => screen.getByRole('button', { name })
const isDisabled = (name: string) =>
    Boolean(button(name).props.accessibilityState?.disabled)
const press = (name: string) =>
    act(async () => {
        fireEvent.press(button(name))
    })

async function passUntil(text: string) {
    for (let waited = 0; waited < 30_000; waited += 1_000) {
        if (screen.queryByText(text)) return
        await pass(1_000)
    }
    expect(screen.getByText(text)).toBeTruthy()
}

beforeEach(() => {
    ;(SecureStore as unknown as { __reset: () => void }).__reset()
    jest.useFakeTimers()
})
afterEach(() => jest.useRealTimers())

describe.each([
    ['LAN', 'lan', true],
    ['Relay', 'relay', false],
] as const)('installing and rolling back over %s', (_label, via, lanReachable) => {
    function lake(
        role: SessionRole = 'owner',
        release: Partial<UpdateStatusResponse> = {}
    ): FakeController {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            lanReachable,
            role,
        })
        controller.releaseStatus = { ...structuredClone(NEWER), ...release }
        controller.previousPlatformVersion = '0.4.8'
        return controller
    }

    async function openSettings(controller: FakeController) {
        const rendered = await renderRouter(routes(controller), {
            initialUrl: '/settings',
        })
        await screen.findByText('0.4.9')
        await screen.findByText('An update is waiting')
        if (controller.role === 'owner') await screen.findByText('Install now')
        return rendered
    }

    async function openSheet(controller: FakeController) {
        const rendered = await openSettings(controller)
        await press('Install now')
        await screen.findByText('- Faster pairing')
        return rendered
    }

    it('confirms with the version and release notes before installing', async () => {
        const controller = lake()
        const rendered = await openSheet(controller)

        expect(rendered.getSegments().at(-1)).toBe('update')
        expect(screen.getByText('Install the update now?')).toBeTruthy()
        expect(screen.getByText('What’s new in Release 0.4.10')).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([])

        await press('Done')
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(controller.releaseUpdates).toEqual([])
    })

    it('sends the install, and the Updating page follows it to its result', async () => {
        const controller = lake()
        const rendered = await openSheet(controller)
        await press('Install now')

        expect(await screen.findByText('Installing an update')).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([
            { type: 'install', via, platformVersion: '0.4.10' },
        ])

        controller.restart()
        await pass(15_000)
        controller.finishReleaseUpdate('installed')
        await passUntil('Updated to 0.4.10')
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(
            await screen.findByText(
                'Last Release update: Installed Release 0.4.10.'
            )
        ).toBeTruthy()
        expect(screen.getByText('Your Controller is up to date')).toBeTruthy()
        expect(controller.releaseUpdates).toHaveLength(1)
    })

    it('refuses when the channel serves another Release by then', async () => {
        const controller = lake()
        await openSheet(controller)
        controller.releaseStatus = {
            ...structuredClone(NEWER),
            availableRelease: { platformVersion: '0.4.11' },
        }
        await press('Install now')
        expect(
            await screen.findByText(/A different Release is available now/)
        ).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([])
        expect(controller.releaseStatus.maintenanceMode).toBe(false)
    })

    it('rolls back after a confirmation and shows why it rolled back', async () => {
        const controller = lake()
        await openSettings(controller)
        await press('Roll back')
        expect(
            screen.getByText('Roll back to the previous Release?')
        ).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([])
        await press('Cancel')
        expect(
            screen.queryByText('Roll back to the previous Release?')
        ).toBeNull()
        await press('Roll back')
        await press('Roll back')

        expect(
            await screen.findByText('Rolling back to the previous Release')
        ).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([{ type: 'rollback', via }])
        controller.finishReleaseUpdate('rolledBack')
        await passUntil('Rolled back')
        expect(
            await screen.findByText('Last Release update: Rolled back.')
        ).toBeTruthy()
        expect(screen.getByText('An Owner asked to roll back.')).toBeTruthy()
        expect(screen.getByText('0.4.8')).toBeTruthy()
    })

    it('lets the Owner retry a stuck rollback', async () => {
        const controller = lake('owner', {
            maintenanceMode: true,
            rollbackStuck: true,
        })
        await openSettings(controller)
        expect(screen.getByText('The rollback is stuck')).toBeTruthy()
        expect(isDisabled('Install now')).toBe(true)
        expect(isDisabled('Try again')).toBe(false)

        await press('Try again')
        await press('Roll back')
        expect(controller.releaseUpdates).toEqual([{ type: 'rollback', via }])
    })

    it('shows the Controller’s refusal and starts nothing', async () => {
        const controller = lake()
        await openSheet(controller)
        controller.role = 'member'
        await press('Install now')
        expect(
            await screen.findByText('Only the home owner can do that')
        ).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([])
    })

    it('disables both actions while the Controller is unreachable', async () => {
        const controller = lake()
        await openSettings(controller)
        controller.goOffline()
        await act(() => reprobe())

        for (const name of ['Install now', 'Roll back']) {
            expect(isDisabled(name)).toBe(true)
            await press(name)
        }
        expect(
            screen.queryByText('Roll back to the previous Release?')
        ).toBeNull()

        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await act(() => reprobe())
        await pass(0)
        expect(isDisabled('Install now')).toBe(false)
        expect(controller.releaseUpdates).toEqual([])
    })

    it('keeps the sheet open but disabled, and queues nothing, while unreachable', async () => {
        const controller = lake()
        const rendered = await openSheet(controller)
        controller.goOffline()
        await act(() => reprobe())

        expect(screen.getByText('Can’t reach the Controller')).toBeTruthy()
        expect(screen.getByText('- Faster pairing')).toBeTruthy()
        expect(isDisabled('Install now')).toBe(true)
        await press('Install now')

        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await act(() => reprobe())
        await pass(10_000)
        expect(rendered.getSegments().at(-1)).toBe('update')
        expect(isDisabled('Install now')).toBe(false)
        expect(controller.releaseUpdates).toEqual([])
    })

    it('never shows a Member either action', async () => {
        const controller = lake('member')
        await openSettings(controller)
        expect(screen.queryByText('Install now')).toBeNull()
        expect(screen.queryByText('Roll back')).toBeNull()

        controller.goOffline()
        await act(() => reprobe())
        expect(screen.queryByText('Install now')).toBeNull()
        expect(screen.queryByText('Roll back')).toBeNull()
    })

    it('offers a Member nothing to install in the sheet', async () => {
        const controller = lake('member')
        await renderRouter(routes(controller), { initialUrl: '/update' })
        expect(
            await screen.findByText('Only an Owner can install an update')
        ).toBeTruthy()
        expect(screen.queryByText('Install now')).toBeNull()
    })
})
