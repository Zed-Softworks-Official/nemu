import { BACKUP_KEY_CHANGED, useController } from '@nemu/controller'
import { FakeCloud, FakeController } from '@nemu/controller/testing'
import type { Plan, SessionRole } from '@nemu/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react-native'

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

function lake(
    role: SessionRole,
    lanReachable = true,
    plan: Plan = 'supporter'
): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        lanReachable,
        acceptedAccessClients: ['phone'],
        role,
        cloud: new FakeCloud({ plan }),
    })
    controller.cloudBackup.enabled = true
    return controller
}

let reprobe: () => Promise<void>

function CaptureReprobe() {
    reprobe = useController().reprobe
    return null
}

async function renderSettings(controller: FakeController) {
    const { services } = await pairedServices(controller)
    await render(
        <HomeSessionProvider homes={[LAKE]} services={services}>
            <UpdatesHost>
                <CaptureReprobe />
                <SettingsScreen />
            </UpdatesHost>
        </HomeSessionProvider>
    )
}

describe('Backups in Settings', () => {
    it('shows an Owner the Last backup and takes a Cloud backup now', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        expect(
            await screen.findByText('Last backup: No Cloud backup yet')
        ).toBeTruthy()

        await fireEvent.press(
            screen.getByRole('button', { name: 'Back up now' })
        )

        expect(
            await screen.findByText('Last backup: Succeeded', { exact: false })
        ).toBeTruthy()
        expect(controller.cloud?.backupsOf('lake')).toHaveLength(1)
    })

    it('says which Plans include Cloud backup on Community', async () => {
        const controller = lake('owner', true, 'community')
        controller.cloudBackup.enabled = false
        await renderSettings(controller)

        expect(
            await screen.findByText(
                'Cloud backup needs an Owner of this Home on Nemu Cloud or Nemu Cloud Plus.'
            )
        ).toBeTruthy()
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
            await screen.findByText('Last backup: Failed', { exact: false })
        ).toBeTruthy()
        expect(
            screen.getByText(/Failed: The backup is over 4 GiB\./)
        ).toBeTruthy()
    })

    it('offers to read the backups again after the read failed', async () => {
        const controller = lake('owner')
        const read = jest
            .spyOn(controller, 'cloudBackupStatus')
            .mockImplementation(() => {
                throw new Error('The Controller is starting.')
            })
        await renderSettings(controller)
        expect(
            await screen.findByText('Couldn’t load the backups')
        ).toBeTruthy()

        read.mockRestore()
        for (const again of screen.getAllByRole('button', {
            name: 'Try again',
        })) {
            await fireEvent.press(again)
        }
        expect(
            await screen.findByText('Last backup: No Cloud backup yet')
        ).toBeTruthy()
    })

    it('keeps the last backup on screen when a later read fails', async () => {
        const controller = lake('owner')
        controller.cloudBackup.lastBackup = {
            state: 'succeeded',
            at: '2026-12-04T03:30:00Z',
        }
        await renderSettings(controller)
        await screen.findByText('Last backup: Succeeded', { exact: false })

        controller.goOffline()
        await act(() => reprobe())
        await screen.findByText('Can’t reach the Controller')
        expect(
            screen.getByText('Last backup: Succeeded', { exact: false })
        ).toBeTruthy()

        const read = jest
            .spyOn(controller, 'cloudBackupStatus')
            .mockImplementation(() => {
                throw new Error('The Controller is starting.')
            })
        controller.lanReachable = true
        await act(() => reprobe())

        await screen.findByText('Couldn’t refresh the backups')
        expect(screen.queryByText('Couldn’t load the backups')).toBeNull()
        expect(
            screen.getByText('Last backup: Succeeded', { exact: false })
        ).toBeTruthy()
        expect(
            screen.getByRole('button', { name: 'Back up now' }).props
                .accessibilityState.disabled
        ).toBe(true)

        read.mockRestore()
        for (const again of screen.getAllByRole('button', {
            name: 'Try again',
        })) {
            await fireEvent.press(again)
        }
        expect(screen.queryByText('Couldn’t refresh the backups')).toBeNull()
        expect(
            screen.getByRole('button', { name: 'Back up now' }).props
                .accessibilityState.disabled
        ).toBe(false)
    })

    it('shows the storage used, and warns from 80%', async () => {
        const controller = lake('owner')
        if (controller.cloud) controller.cloud.usedBytes = 800_000_000
        await renderSettings(controller)

        expect(
            await screen.findByText('Cloud backup storage: 800 MB of 1 GB used')
        ).toBeTruthy()
        expect(
            screen.getByText('Cloud backup storage is almost full')
        ).toBeTruthy()
    })

    it('says to save a local backup after one didn’t fit', async () => {
        const controller = lake('owner')
        controller.cloudBackup.lastBackup = {
            state: 'failed',
            code: 'storage_limit',
            reason: 'It is over the storage.',
            at: '2026-12-04T03:30:00Z',
        }
        await renderSettings(controller)

        expect(
            await screen.findByText('The last Cloud backup didn’t fit')
        ).toBeTruthy()
        expect(
            screen.getByText('Save a local backup', { exact: false })
        ).toBeTruthy()
    })

    it('warns an Owner after three nights without a Cloud backup', async () => {
        const controller = lake('owner')
        controller.cloudBackupNightsWithoutSuccess = 3
        await renderSettings(controller)

        expect(
            await screen.findByText(
                'No Cloud backup has succeeded for 3 nights in a row'
            )
        ).toBeTruthy()
    })

    it('tells an Owner once that the Backup key changed since they last looked', async () => {
        const controller = lake('owner')
        await renderSettings(controller)
        expect(
            await screen.findByText('Last backup: No Cloud backup yet')
        ).toBeTruthy()
        expect(screen.queryByText(BACKUP_KEY_CHANGED.title)).toBeNull()
        screen.unmount()

        controller.rotateBackupKey()
        await renderSettings(controller)
        expect(
            await screen.findByText(BACKUP_KEY_CHANGED.description)
        ).toBeTruthy()
        screen.unmount()

        await renderSettings(controller)
        expect(
            await screen.findByText('Last backup: No Cloud backup yet')
        ).toBeTruthy()
        expect(screen.queryByText(BACKUP_KEY_CHANGED.title)).toBeNull()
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

        expect(await screen.findByText('Updates')).toBeTruthy()
        expect(screen.queryByText('Backups')).toBeNull()
        expect(screen.queryByText(/backup/i)).toBeNull()
        expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull()
    })
})
