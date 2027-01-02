import { FakeController } from '@nemu/controller/testing'
import type { SessionRole, UpdateStatusResponse } from '@nemu/protocol'
import { act, render, screen } from '@testing-library/react-native'

import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
import { pairedServices } from '~/test/home-session-services'
import { UpdatesHost } from '~/test/updates-host'
import SettingsScreen from '../app/(app)/(tabs)/(home,devices,energy)/settings'

jest.mock('expo-router', () => ({
    useRouter: () => ({ push: () => {} }),
    useIsFocused: () => true,
    useSegments: () => [],
}))

jest.mock('~/components/drawer-menu-button', () => ({
    DrawerMenuButton: () => null,
}))

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }

const NEWER: UpdateStatusResponse = {
    platformVersion: '2026.11.0',
    channel: 'stable',
    newerReleaseAvailable: true,
    maintenanceMode: false,
    rollbackSnapshotAvailable: false,
    rollbackStuck: false,
}

const WAITING = 'An update is waiting'
const OWNER_ONLY = 'Install now'

async function renderSettings(controller: FakeController) {
    const { services } = await pairedServices(controller)
    await render(
        <HomeSessionProvider homes={[LAKE]} services={services}>
            <UpdatesHost>
                <SettingsScreen />
            </UpdatesHost>
        </HomeSessionProvider>
    )
}

describe.each([
    ['LAN', 'lan', true],
    ['Relay', 'relay', false],
] as const)('Updates in Settings over %s', (_label, mode, lanReachable) => {
    function lake(role: SessionRole): FakeController {
        const controller = new FakeController({
            controllerId: 'lake',
            name: 'Lake House',
            lanReachable,
            acceptedAccessClients: ['phone'],
            role,
        })
        controller.releaseStatus = structuredClone(NEWER)
        return controller
    }

    it('shows an Owner the installed Release and the Owner-only parts', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        expect(await screen.findByText('2026.11.0')).toBeTruthy()
        expect(screen.getByText('Stable')).toBeTruthy()
        expect(screen.getByText(WAITING)).toBeTruthy()
        expect(await screen.findByText(OWNER_ONLY)).toBeTruthy()
        expect(controller.releaseStatusRequests).toEqual([mode])
        expect(screen.queryByText('Controller health')).toBeNull()
        expect(screen.queryByLabelText(/^(Relay|MQTT|Database):/)).toBeNull()
        expect(controller.systemStatusRequests).toEqual([])
    })

    it('shows a Member the installed Release without the Owner-only parts', async () => {
        const controller = lake('member')
        await renderSettings(controller)

        expect(await screen.findByText('2026.11.0')).toBeTruthy()
        expect(screen.getByText(WAITING)).toBeTruthy()
        expect(screen.queryByText('Stable')).toBeNull()
        expect(screen.queryByText(OWNER_ONLY)).toBeNull()
        expect(controller.releaseStatusRequests).toEqual([mode])
    })

    it('says when nothing waits', async () => {
        const controller = lake('owner')
        controller.releaseStatus = {
            ...NEWER,
            channel: 'canary',
            newerReleaseAvailable: false,
        }
        await renderSettings(controller)

        expect(await screen.findByText('2026.11.0')).toBeTruthy()
        expect(screen.getByText('Canary')).toBeTruthy()
        expect(screen.getByText('Your Controller is up to date')).toBeTruthy()
    })

    function holdReleaseCheck(controller: FakeController): () => Promise<void> {
        let finish = () => {}
        controller.releaseCheck = new Promise((resolve) => {
            finish = resolve
        })
        return () =>
            act(async () => {
                finish()
            })
    }

    it('shows the installed Release before the update check finishes', async () => {
        const controller = lake('owner')
        const finishCheck = holdReleaseCheck(controller)
        await renderSettings(controller)

        expect(await screen.findByText('2026.11.0')).toBeTruthy()
        expect(screen.getByText('Stable')).toBeTruthy()
        expect(screen.getByText('Checking for updates…')).toBeTruthy()
        expect(screen.queryByText(WAITING)).toBeNull()
        expect(screen.queryByText(OWNER_ONLY)).toBeNull()

        await finishCheck()

        expect(await screen.findByText(WAITING)).toBeTruthy()
        expect(screen.getByText(OWNER_ONLY)).toBeTruthy()
        expect(screen.queryByText('Checking for updates…')).toBeNull()
        expect(controller.releaseStatusRequests).toEqual([mode])
    })

    it('tells everyone when the installed Release cannot be read', async () => {
        const controller = lake('owner')
        controller.releaseStatus = null
        await renderSettings(controller)

        expect(
            await screen.findByText('The Updater is unavailable')
        ).toBeTruthy()
        expect(screen.queryByText(OWNER_ONLY)).toBeNull()
    })
})

describe('Updates in Settings while offline', () => {
    it('says when its updates appear and hides the Owner-only parts', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            name: 'Lake House',
            lanReachable: false,
            relayReachable: false,
            acceptedAccessClients: ['phone'],
            role: 'owner',
        })
        controller.releaseStatus = structuredClone(NEWER)
        await renderSettings(controller)

        expect(
            await screen.findByText(
                'Updates appear here once it can be reached.'
            )
        ).toBeTruthy()
        expect(screen.queryByText(OWNER_ONLY)).toBeNull()
        expect(controller.releaseStatusRequests).toEqual([])
    })
})
