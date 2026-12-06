import { OLD_FILES_KEEP_OLD_KEY } from '@nemu/controller'
import { FakeCloud, FakeController } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import { fireEvent, render, screen } from '@testing-library/react-native'

import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
import { pairedServices } from '~/test/home-session-services'
import SettingsScreen from '../app/(app)/(tabs)/(home,devices,energy)/settings'

// Settings opens the update sheet; update-sheet.test.tsx covers the routes.
jest.mock('expo-router', () => ({
    useRouter: () => ({ push: () => {} }),
    useSegments: () => [],
}))

// The header's menu button needs the drawer navigator, which isn't under test.
jest.mock('~/components/drawer-menu-button', () => ({
    DrawerMenuButton: () => null,
}))

// The share sheet is the seam: what the phone hands it.
const mockShared: Array<{ file: Uint8Array; name: string }> = []
jest.mock('~/lib/backup-file', () => ({
    shareBackupFile: async (file: Uint8Array, name: string) => {
        mockShared.push({ file, name })
    },
}))

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }

beforeEach(() => {
    mockShared.length = 0
})

function lake(role: SessionRole, lanReachable = true): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        lanReachable,
        acceptedAccessClients: ['phone'],
        role,
        cloud: new FakeCloud({ plan: 'supporter' }),
    })
    controller.cloudBackup.enabled = true
    return controller
}

async function renderSettings(controller: FakeController) {
    const { services } = await pairedServices(controller)
    await render(
        <HomeSessionProvider homes={[LAKE]} services={services}>
            <SettingsScreen />
        </HomeSessionProvider>
    )
}

describe('Backups in Settings', () => {
    it('shows an Owner the Last backup and takes a Cloud backup now', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        expect(await screen.findByText('No Cloud backup yet.')).toBeTruthy()

        await fireEvent.press(
            screen.getByRole('button', { name: 'Back up now' })
        )

        expect(
            await screen.findByText('Last backup succeeded', { exact: false })
        ).toBeTruthy()
        expect(controller.cloud?.backupsOf('lake')).toHaveLength(1)
    })

    it('shows the failed Last backup and its reason', async () => {
        const controller = lake('owner')
        controller.cloudBackup.lastBackup = {
            state: 'failed',
            reason: 'The backup is over 4 GiB.',
            at: '2026-12-04T03:30:00Z',
        }
        await renderSettings(controller)

        expect(
            await screen.findByText('Last backup failed', { exact: false })
        ).toBeTruthy()
        expect(screen.getByText('The backup is over 4 GiB.')).toBeTruthy()
    })

    it('warns an Owner after three nights without a Cloud backup', async () => {
        const controller = lake('owner')
        controller.cloudBackupNightsWithoutSuccess = 3
        await renderSettings(controller)

        expect(
            await screen.findByText(
                'Lake House has gone 3 nights without a Cloud backup.'
            )
        ).toBeTruthy()
    })

    it('tells an Owner once that the Backup key changed since they last looked', async () => {
        const controller = lake('owner')
        await renderSettings(controller)
        expect(await screen.findByText('No Cloud backup yet.')).toBeTruthy()
        expect(screen.queryByText(OLD_FILES_KEEP_OLD_KEY)).toBeNull()
        screen.unmount()

        // Someone stopped being an Owner, so Core made a new Backup key.
        controller.rotateBackupKey()
        await renderSettings(controller)
        expect(await screen.findByText(OLD_FILES_KEEP_OLD_KEY)).toBeTruthy()
        screen.unmount()

        await renderSettings(controller)
        expect(await screen.findByText('No Cloud backup yet.')).toBeTruthy()
        expect(screen.queryByText(OLD_FILES_KEEP_OLD_KEY)).toBeNull()
    })

    it('says Cloud backup is off and offers no Back up now', async () => {
        const controller = lake('owner')
        controller.cloudBackup.enabled = false
        await renderSettings(controller)

        expect(
            await screen.findByText('Cloud backup is off', { exact: false })
        ).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull()
    })

    it('saves a backup file through the share sheet on the Home network', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        await fireEvent.press(
            await screen.findByRole('button', {
                name: 'Save a backup to this phone',
            })
        )

        expect(await screen.findByText('Backup saved.')).toBeTruthy()
        expect(mockShared).toHaveLength(1)
        expect(mockShared[0]?.file).toEqual(controller.homeBackupFile)
        expect(mockShared[0]?.name).toMatch(/^Lake House .*\.nemubackup$/)
        expect(controller.localBackups).toHaveLength(1)
    })

    it('says a backup file needs the Home network over the Relay', async () => {
        const controller = lake('owner', false)
        await renderSettings(controller)

        expect(
            await screen.findByText(
                'Saving a backup to this phone needs the Home network.'
            )
        ).toBeTruthy()
        expect(
            screen.queryByRole('button', {
                name: 'Save a backup to this phone',
            })
        ).toBeNull()
        expect(screen.getByRole('button', { name: 'Back up now' })).toBeTruthy()
    })

    it('shows a Member nothing about backups', async () => {
        const controller = lake('member')
        controller.cloudBackupNightsWithoutSuccess = 3
        await renderSettings(controller)

        expect(await screen.findByText('Release')).toBeTruthy()
        expect(screen.queryByText('Backups')).toBeNull()
        expect(screen.queryByText(/backup/i)).toBeNull()
        expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull()
    })
})
