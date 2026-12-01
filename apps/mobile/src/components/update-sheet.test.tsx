import { ControllerProvider, useController } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type { SessionRole, UpdateStatusResponse } from '@nemu/protocol'
import { Slot } from 'expo-router'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
} from 'expo-router/testing-library'
import { useEffect } from 'react'

// The drawer animates with Reanimated, whose Jest mock can't load under
// Reanimated 4.7. Render its content and scene without the animation.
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

// The Home list needs Clerk and Convex; the Controller is the real seam.
jest.mock('~/components/home-session', () => ({
    useHomeSession: () => ({
        activeHome: { controllerId: 'lake', name: 'Lake House' },
        clearPairing: () => {},
        switchHome: () => {},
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

const TABS = '../app/(app)/(tabs)/(home,devices,energy)'
let reprobe: () => Promise<void>

function CaptureReprobe() {
    const controller = useController()
    useEffect(() => {
        reprobe = controller.reprobe
    }, [controller])
    return null
}

function routes(controller: FakeController) {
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
            >
                <CaptureReprobe />
                <Slot />
            </ControllerProvider>
        ),
        '(app)/_layout': require('../app/(app)/_layout'),
        '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
        '(app)/(tabs)/(home,devices,energy)/_layout': require(
            `${TABS}/_layout`
        ),
        '(app)/(tabs)/(home)/index': () => null,
        '(app)/(tabs)/(devices)/devices': () => null,
        '(app)/(tabs)/(energy)/energy': () => null,
        '(app)/(tabs)/(home,devices,energy)/settings': require(
            `${TABS}/settings`
        ),
        '(app)/(tabs)/(home,devices,energy)/update': require(`${TABS}/update`),
    }
}

const button = (name: string) => screen.getByRole('button', { name })
const isDisabled = (name: string) =>
    Boolean(button(name).props.accessibilityState?.disabled)
const press = (name: string) =>
    act(async () => {
        fireEvent.press(button(name))
    })
/** Long enough for the connection to reconnect and read Release status. */
const pass = (ms = 5_000) =>
    act(async () => {
        await jest.advanceTimersByTimeAsync(ms)
    })

/** Lets time pass a second at a time until `text` shows, for up to 30 s. */
async function passUntil(text: string) {
    for (let waited = 0; waited < 30_000; waited += 1_000) {
        if (screen.queryByText(text)) return
        await pass(1_000)
    }
    expect(screen.getByText(text)).toBeTruthy()
}

beforeEach(() => jest.useFakeTimers())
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
        await screen.findByText(
            controller.role === 'owner'
                ? 'Install update'
                : 'An Owner of Lake House can install it.'
        )
        return rendered
    }

    async function openSheet(controller: FakeController) {
        const rendered = await openSettings(controller)
        await press('Install update')
        await screen.findByText('- Faster pairing')
        return rendered
    }

    it('confirms with the version and release notes before installing', async () => {
        const controller = lake()
        const rendered = await openSheet(controller)

        expect(rendered.getSegments().at(-1)).toBe('update')
        expect(screen.getByText('0.4.10')).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([])

        await press('Done')
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(controller.releaseUpdates).toEqual([])
    })

    it('says when the Release has no notes', async () => {
        const controller = lake('owner', {
            availableRelease: { platformVersion: '0.4.10', releaseNotes: null },
        })
        await openSettings(controller)
        await press('Install update')
        expect(
            await screen.findByText(
                'This Release was published without release notes.'
            )
        ).toBeTruthy()
    })

    it('sends the install, and the Updating page follows it to its result', async () => {
        const controller = lake()
        const rendered = await openSheet(controller)
        await press('Install now')

        expect(await screen.findByText('Updating Lake House')).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([
            { type: 'install', via, platformVersion: '0.4.10' },
        ])

        controller.restart()
        await pass(15_000)
        controller.finishReleaseUpdate('installed')
        await passUntil('Updated to 0.4.10')
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(
            await screen.findByText('Last update: Installed Release 0.4.10.')
        ).toBeTruthy()
        expect(screen.getByText('This is the latest Release.')).toBeTruthy()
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
        expect(controller.releaseUpdates).toEqual([])
        await press('Cancel')
        await press('Roll back')
        await press('Roll back now')

        expect(await screen.findByText('Rolling back Lake House')).toBeTruthy()
        expect(controller.releaseUpdates).toEqual([{ type: 'rollback', via }])
        controller.finishReleaseUpdate('rolledBack')
        await passUntil('Rolled back')
        expect(
            await screen.findByText('Last update: Rolled back.')
        ).toBeTruthy()
        expect(screen.getByText('An Owner asked to roll back.')).toBeTruthy()
        expect(screen.getByText('0.4.8')).toBeTruthy()
    })

    it('lets the Owner retry a stuck rollback on a Controller that predates Updates', async () => {
        const controller = lake('owner', {
            maintenanceMode: true,
            rollbackStuck: true,
        })
        await openSettings(controller)
        expect(
            screen.getByText(
                'A rollback could not finish. The Controller keeps retrying, or you can retry it now.'
            )
        ).toBeTruthy()
        expect(isDisabled('Install update')).toBe(true)
        expect(isDisabled('Roll back')).toBe(false)

        await press('Roll back')
        await press('Roll back now')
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

        for (const name of ['Install update', 'Roll back']) {
            expect(isDisabled(name)).toBe(true)
            await press(name)
        }
        expect(screen.queryByText('Roll back now')).toBeNull()

        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await act(() => reprobe())
        await pass(0)
        expect(isDisabled('Install update')).toBe(false)
        expect(controller.releaseUpdates).toEqual([])
    })

    it('keeps the sheet open but disabled, and queues nothing, while unreachable', async () => {
        const controller = lake()
        const rendered = await openSheet(controller)
        controller.goOffline()
        await act(() => reprobe())

        expect(screen.getByText('Showing the last known state')).toBeTruthy()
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
        expect(screen.queryByText('Install update')).toBeNull()
        expect(screen.queryByText('Roll back')).toBeNull()

        controller.goOffline()
        await act(() => reprobe())
        expect(screen.queryByText('Install update')).toBeNull()
        expect(screen.queryByText('Roll back')).toBeNull()
    })

    it('offers a Member nothing to install in the sheet', async () => {
        const controller = lake('member')
        await renderRouter(routes(controller), { initialUrl: '/update' })
        expect(
            await screen.findByText('Only an Owner can install an update.')
        ).toBeTruthy()
        expect(screen.queryByText('Install now')).toBeNull()
    })
})
