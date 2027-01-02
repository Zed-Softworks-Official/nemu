import {
    CLOUD_BACKUP_NEEDS_PLAN,
    createMemoryBackupKeyStore,
} from '@nemu/controller'
import {
    FakeCloud,
    FakeController,
    FakeTransport,
    fakeBackupFile,
} from '@nemu/controller/testing'
import type { LocalBackupRecord, Plan } from '@nemu/protocol'
import {
    fireEvent,
    isInaccessible,
    screen,
    waitFor,
    within,
} from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { BackupsManager } from './backups-manager'

const files = vi.hoisted(() => ({
    saved: [] as { name: string; bytes: Uint8Array }[],
    opened: [] as string[],
}))

vi.mock('~/lib/save-file', () => ({
    saveFile: (name: string, bytes: Uint8Array) => {
        files.saved.push({ name, bytes })
    },
}))

vi.mock('~/lib/navigate-away', () => ({
    navigateAway: (url: string) => files.opened.push(url),
}))

const HOME = 'lake'
const RESTORED = { timeout: 10_000 }

beforeEach(() => {
    files.saved = []
    files.opened = []
})

function record(
    id: string,
    createdAt: string,
    keyGeneration = 1
): LocalBackupRecord {
    return {
        id,
        createdAt,
        savedBy: { userId: 'user_ben', email: 'ben@example.com' },
        bytes: 3 * 1024 * 1024,
        platformVersion: '0.4.0',
        keyGeneration,
    }
}

function home(options?: {
    lanReachable?: boolean
    role?: 'owner' | 'member'
    plan?: Plan
}) {
    const cloud = new FakeCloud({ plan: options?.plan ?? 'supporter' })
    const controller = new FakeController({
        controllerId: HOME,
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: options?.lanReachable ?? true,
        role: options?.role ?? 'owner',
        cloud,
    })
    controller.backupPieceBytes = 1024
    return { controller, cloud }
}

function show(controller: FakeController, cloud: FakeCloud) {
    return renderWithController(
        <BackupsManager cloud={{ convex: cloud.convex, api: cloud.api }} />,
        controller
    )
}

async function backupRows() {
    const list = await screen.findByRole('list', { name: 'Backups' })
    return within(list).getAllByRole('listitem')
}

function backupFile(controllerId: string): File {
    return new File([fakeBackupFile({ controllerId })], 'lake.nemubackup')
}

describe('Backups page', () => {
    it('lists Cloud backups and local backup records, newest first', async () => {
        const { controller, cloud } = home()
        cloud.store(HOME, new Uint8Array(2048))
        controller.localBackups = [
            record('local-new', new Date(Date.now() + 60_000).toISOString()),
            record('local-old', '2026-01-01T00:00:00.000Z'),
        ]
        show(controller, cloud)

        const rows = await backupRows()
        expect(rows).toHaveLength(3)
        expect(rows[0]).toHaveTextContent('Saved as a file')
        expect(rows[0]).toHaveTextContent('ben@example.com')
        expect(rows[0]).toHaveTextContent('3.0 MB')
        expect(rows[0]).toHaveTextContent('0.4.0')
        expect(rows[1]).toHaveTextContent('Cloud backup')
        expect(rows[2]).toHaveTextContent('Saved as a file')
    })

    it('says a backup under an older key opens only with that key', async () => {
        const { controller, cloud } = home()
        controller.localBackups = [record('local-a', '2026-01-01T00:00:00Z')]
        controller.rotateBackupKey()
        show(controller, cloud)

        const [row] = await backupRows()
        expect(row).toHaveTextContent(
            /opens only with the old key or the Recovery Key from that time/
        )
    })

    it('shows a Member nothing about backups', async () => {
        const { controller, cloud } = home({ role: 'member' })
        controller.localBackups = [record('local-a', '2026-01-01T00:00:00Z')]
        show(controller, cloud)

        expect(
            await screen.findByText(/Backups are for the Home’s Owners/)
        ).toBeInTheDocument()
        expect(screen.queryByRole('list', { name: 'Backups' })).toBeNull()
        expect(screen.queryByText(/Last backup/)).toBeNull()
    })

    it('turns off the Local-link-only actions over the Relay and says why', async () => {
        const { controller, cloud } = home({ lanReachable: false })
        cloud.store(HOME, new Uint8Array(10))
        controller.cloudBackup.enabled = true
        show(controller, cloud)

        await backupRows()
        expect(
            screen.getByRole('button', { name: 'Save a backup file' })
        ).toBeDisabled()
        expect(
            screen.getByRole('button', { name: 'Restore from a file' })
        ).toBeDisabled()
        expect(
            screen.getByRole('button', { name: 'Replace the Recovery Key' })
        ).toBeDisabled()
        expect(
            screen.getByRole('button', { name: /Restore onto this Controller/ })
        ).toBeDisabled()
        expect(
            screen.getAllByText(/need the Home network/).length
        ).toBeGreaterThan(0)
        expect(
            screen.getByRole('button', { name: 'Back up now' })
        ).toBeEnabled()
        expect(screen.getByRole('button', { name: /Download/ })).toBeEnabled()
    })

    it('deletes a local backup record, saying the file stays', async () => {
        const { controller, cloud } = home()
        controller.localBackups = [record('local-a', '2026-01-01T00:00:00Z')]
        show(controller, cloud)

        const [row] = await backupRows()
        fireEvent.click(
            within(row as HTMLElement).getByRole('button', {
                name: 'Delete record',
            })
        )
        const dialog = await screen.findByRole('alertdialog')
        expect(dialog).toHaveTextContent(/file itself isn’t touched/)
        fireEvent.click(
            within(dialog).getByRole('button', { name: 'Delete record' })
        )

        await waitFor(() => expect(controller.localBackups).toEqual([]))
        expect(await screen.findByText('No backups yet.')).toBeInTheDocument()
    })

    it('warns harder before deleting the last Cloud backup', async () => {
        const { controller, cloud } = home()
        const first = cloud.store(HOME, new Uint8Array(10))
        cloud.store(HOME, new Uint8Array(10))
        show(controller, cloud)

        let rows = await backupRows()
        fireEvent.click(
            within(rows[0] as HTMLElement).getByRole('button', {
                name: 'Delete',
            })
        )
        let dialog = await screen.findByRole('alertdialog')
        expect(dialog).not.toHaveTextContent(/only Cloud backup/)
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(async () => expect(await backupRows()).toHaveLength(1))

        rows = await backupRows()
        fireEvent.click(
            within(rows[0] as HTMLElement).getByRole('button', {
                name: 'Delete',
            })
        )
        dialog = await screen.findByRole('alertdialog')
        expect(dialog).toHaveTextContent(/only Cloud backup/)
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(cloud.backupsOf(HOME)).toEqual([]))
        expect(first).toBeTruthy()
    })

    it('downloads a Cloud backup straight from Convex', async () => {
        const { controller, cloud } = home({ lanReachable: false })
        const backupId = cloud.store(HOME, new Uint8Array(10))
        show(controller, cloud)

        await backupRows()
        fireEvent.click(screen.getByRole('button', { name: /Download/ }))

        await waitFor(() => expect(files.opened).toHaveLength(1))
        expect(files.opened[0]).toMatch(/grant=/)
        expect(cloud.grants).toEqual([{ backupId }])
    })

    it('saves a local backup as a browser download', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        fireEvent.click(
            await screen.findByRole('button', { name: 'Save a backup file' })
        )

        await waitFor(() => expect(files.saved).toHaveLength(1))
        expect(files.saved[0]?.name).toMatch(/\.nemubackup$/)
        expect(Array.from(files.saved[0]?.bytes ?? [])).toEqual(
            Array.from(controller.homeBackupFile)
        )
        expect(await backupRows()).toHaveLength(1)
    })

    it('restores a file onto this Controller once the Owner confirms', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        const input = await screen.findByLabelText('Backup file to restore')
        fireEvent.change(input, { target: { files: [backupFile(HOME)] } })
        const dialog = await screen.findByRole('alertdialog')
        expect(dialog).toHaveTextContent(/replaces this Home/)
        expect(
            within(dialog).queryByRole('checkbox', { name: /turned off/ })
        ).toBeNull()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))

        await waitFor(() => expect(controller.restores).toHaveLength(1))
        controller.finishRestart()
        expect(
            await screen.findByText(
                /The Home was restored/,
                undefined,
                RESTORED
            )
        ).toBeInTheDocument()
    }, 15_000)

    it('offers restoring from a file as one control to assistive tech', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        await screen.findByRole('button', { name: 'Restore from a file' })
        expect(
            isInaccessible(screen.getByLabelText('Backup file to restore'))
        ).toBe(true)
    })

    it('asks the Owner to confirm another Controller is retired before restoring its backup', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        const input = await screen.findByLabelText('Backup file to restore')
        fireEvent.change(input, { target: { files: [backupFile('old-home')] } })
        const dialog = await screen.findByRole('alertdialog')
        const restore = within(dialog).getByRole('button', { name: 'Restore' })
        expect(restore).toBeDisabled()
        fireEvent.click(
            within(dialog).getByRole('checkbox', { name: /turned off/ })
        )
        expect(restore).toBeEnabled()
        fireEvent.click(restore)

        await waitFor(() => expect(controller.restores).toHaveLength(1))
    })

    it('says to pair again when the restored Home doesn’t know this browser', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        const input = await screen.findByLabelText('Backup file to restore')
        fireEvent.change(input, { target: { files: [backupFile(HOME)] } })
        const dialog = await screen.findByRole('alertdialog')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))
        await waitFor(() => expect(controller.restores).toHaveLength(1))
        controller.forgetAccessClient(DASHBOARD_ACCESS_CLIENT_ID)
        controller.finishRestart()

        expect(
            await screen.findByText(
                /before this phone or browser was paired/,
                undefined,
                RESTORED
            )
        ).toBeInTheDocument()
    }, 15_000)

    it('restores a Cloud backup onto this Controller', async () => {
        const { controller, cloud } = home()
        cloud.store(HOME, controller.homeBackupFile)
        show(controller, cloud)

        await backupRows()
        fireEvent.click(
            screen.getByRole('button', { name: /Restore onto this Controller/ })
        )
        const dialog = await screen.findByRole('alertdialog')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))

        await waitFor(() => expect(controller.restores).toHaveLength(1))
        controller.finishRestart()
        expect(
            await screen.findByText(
                /The Home was restored/,
                undefined,
                RESTORED
            )
        ).toBeInTheDocument()
    }, 15_000)
})

describe('When something fails', () => {
    it('says why a file couldn’t be read instead of doing nothing', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)
        const file = backupFile(HOME)
        file.arrayBuffer = () =>
            Promise.reject(new Error('The file is no longer there'))

        fireEvent.change(
            await screen.findByLabelText('Backup file to restore'),
            { target: { files: [file] } }
        )

        const notice = await screen.findByRole('alert')
        expect(notice).toHaveTextContent(/Couldn’t read lake\.nemubackup/)
        expect(notice).toHaveTextContent(/The file is no longer there/)
        expect(screen.queryByRole('alertdialog')).toBeNull()
    })

    it('refuses a file that isn’t a Home backup before asking to restore it', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        fireEvent.change(
            await screen.findByLabelText('Backup file to restore'),
            { target: { files: [new File(['holiday'], 'holiday.jpg')] } }
        )

        expect(
            await screen.findByText('That file isn’t a Nemu Home backup')
        ).toBeInTheDocument()
        expect(screen.queryByRole('alertdialog')).toBeNull()
    })

    it('asks for the Recovery Key when this browser’s key can’t be looked up', async () => {
        const { controller, cloud } = home()
        const backupKeyStore = createMemoryBackupKeyStore()
        backupKeyStore.load = () =>
            Promise.reject(new Error('The database is locked'))
        renderWithController(
            <BackupsManager
                backupKeyStore={backupKeyStore}
                cloud={{ convex: cloud.convex, api: cloud.api }}
            />,
            controller
        )

        fireEvent.change(
            await screen.findByLabelText('Backup file to restore'),
            { target: { files: [backupFile('old-home')] } }
        )

        const dialog = await screen.findByRole('alertdialog')
        expect(dialog).toHaveTextContent(
            /Couldn’t look up this browser’s key for the backup/
        )
        expect(within(dialog).getByLabelText('Recovery Key')).toBeEnabled()
    })

    it('keeps the last known backups with their controls off while the Controller can’t be reached', async () => {
        const { controller, cloud } = home()
        controller.localBackups = [record('local-a', '2026-01-01T00:00:00Z')]
        renderWithController(
            <>
                <Reconnect />
                <BackupsManager
                    cloud={{ convex: cloud.convex, api: cloud.api }}
                />
            </>,
            controller
        )
        await backupRows()

        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        expect(await backupRows()).toHaveLength(1)
        expect(
            screen.getByRole('button', { name: 'Delete record' })
        ).toBeDisabled()
    })

    it('turns the controls of stale backups off until a failed refresh works', async () => {
        const { controller, cloud } = home()
        controller.localBackups = [
            record('local-a', '2026-01-01T00:00:00Z'),
            record('local-b', '2026-01-02T00:00:00Z'),
        ]
        show(controller, cloud)
        await backupRows()

        const read = vi
            .spyOn(FakeTransport.prototype, 'listBackups')
            .mockRejectedValue(new Error('The Controller didn’t answer.'))
        const [first] = screen.getAllByRole('button', { name: 'Delete record' })
        if (!first) throw new Error('no Delete record button')
        fireEvent.click(first)
        fireEvent.click(
            within(await screen.findByRole('alertdialog')).getByRole('button', {
                name: 'Delete record',
            })
        )
        expect(
            await screen.findByText('Couldn’t refresh the backups')
        ).toBeInTheDocument()
        for (const button of screen.getAllByRole('button', {
            name: 'Delete record',
        })) {
            expect(button).toBeDisabled()
        }
        expect(
            screen.getByRole('button', { name: 'Save a backup file' })
        ).toBeEnabled()

        read.mockRestore()
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        await waitFor(() =>
            expect(
                screen.getByRole('button', { name: 'Delete record' })
            ).toBeEnabled()
        )
    })
})

describe('Restoring under an older Backup key', () => {
    function oldCloudBackup() {
        const { controller, cloud } = home()
        cloud.store(HOME, controller.homeBackupFile, 1)
        controller.rotateBackupKey()
        return { controller, cloud }
    }

    async function openRestore() {
        await backupRows()
        fireEvent.click(
            screen.getByRole('button', { name: /Restore onto this Controller/ })
        )
        return await screen.findByRole('alertdialog')
    }

    it('asks for the Recovery Key from then and sends it with the restore', async () => {
        const { controller, cloud } = oldCloudBackup()
        show(controller, cloud)

        const dialog = await openRestore()
        expect(dialog).toHaveTextContent(/Owner’s phone/)
        fireEvent.change(within(dialog).getByLabelText(/Recovery Key/), {
            target: { value: 'OLD0-KEY0' },
        })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))

        await waitFor(() => expect(controller.restores).toHaveLength(1))
        expect(controller.restores[0]?.key).toEqual({
            recoveryKey: 'OLD0-KEY0',
        })
    })

    it('restores with the older key this browser still holds, without asking', async () => {
        const { controller, cloud } = home()
        cloud.store(HOME, controller.homeBackupFile, 1)
        const older = controller.backupKey
        const held = createMemoryBackupKeyStore()
        await held.save(HOME, older)
        controller.rotateBackupKey()
        renderWithController(
            <BackupsManager
                backupKeyStore={held}
                cloud={{ convex: cloud.convex, api: cloud.api }}
            />,
            controller
        )

        const dialog = await openRestore()
        expect(within(dialog).queryByLabelText(/Recovery Key/)).toBeNull()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Restore' }))

        await waitFor(() => expect(controller.restores).toHaveLength(1))
        expect(controller.restores[0]?.key).toEqual({
            backupKey: Buffer.from(older.privateKey).toString('base64url'),
        })
    })

    it(
        'asks again, with the Recovery Key required, when the Controller doesn’t hold that key',
        { timeout: 15_000 },
        async () => {
            const { controller, cloud } = oldCloudBackup()
            controller.restoreAnswer = { refuse: 'backup_key_required' }
            show(controller, cloud)

            let dialog = await openRestore()
            fireEvent.click(
                within(dialog).getByRole('button', { name: 'Restore' })
            )

            dialog = await screen.findByRole('alertdialog', undefined, RESTORED)
            expect(within(dialog).getByRole('alert')).toHaveTextContent(
                /backup_key_required/
            )
            expect(dialog).toHaveTextContent(/neither does the Controller/)
            const restore = within(dialog).getByRole('button', {
                name: 'Restore',
            })
            expect(restore).toBeDisabled()
            controller.restoreAnswer = 'started'
            fireEvent.change(within(dialog).getByLabelText(/Recovery Key/), {
                target: { value: 'OLD0-KEY0' },
            })
            fireEvent.click(restore)

            await waitFor(() => expect(controller.restores).toHaveLength(1))
            expect(controller.restores[0]?.key).toEqual({
                recoveryKey: 'OLD0-KEY0',
            })
        }
    )
})

describe('Cloud backup settings', () => {
    it('turns Cloud backup on, and warns that off deletes the Cloud backups', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        const toggle = await screen.findByRole('switch', {
            name: 'Cloud backup',
        })
        await waitFor(() => expect(toggle).toBeEnabled())
        fireEvent.click(toggle)
        await waitFor(() => expect(controller.cloudBackup.enabled).toBe(true))

        fireEvent.click(toggle)
        const dialog = await screen.findByRole('alertdialog')
        expect(dialog).toHaveTextContent(/deletes this Home’s Cloud backups/)
        fireEvent.click(
            within(dialog).getByRole('button', { name: 'Turn off' })
        )
        await waitFor(() => expect(controller.cloudBackup.enabled).toBe(false))
    })

    it('backs up now and shows the Last backup and retention', async () => {
        const { controller, cloud } = home()
        controller.cloudBackup.enabled = true
        show(controller, cloud)

        expect(await screen.findByText('No Cloud backup yet')).toBeVisible()
        const now = screen.getByRole('button', { name: 'Back up now' })
        await waitFor(() => expect(now).toBeEnabled())
        fireEvent.click(now)

        expect(await screen.findByText(/^Succeeded/)).toBeVisible()
        expect(await screen.findByText('1 of 7 kept')).toBeVisible()
    })

    it('shows the storage used, and warns from 80%', async () => {
        const { controller, cloud } = home()
        cloud.usedBytes = 790_000_000
        const { unmount } = show(controller, cloud)
        expect(await screen.findByText('790 MB of 1 GB used')).toBeVisible()
        expect(screen.queryByText(/storage is almost full/)).toBeNull()
        unmount()

        cloud.usedBytes = 800_000_000
        show(controller, cloud)
        expect(
            await screen.findByText('Cloud backup storage is almost full')
        ).toBeVisible()
    })

    it('says to save a local backup after one didn’t fit, in one notice', async () => {
        const { controller, cloud } = home()
        controller.cloudBackup.enabled = true
        controller.cloudBackup.lastBackup = {
            state: 'failed',
            code: 'storage_limit',
            reason: 'It is over the storage.',
            at: '2026-12-04T03:30:00Z',
        }
        controller.cloudBackupNightsWithoutSuccess = 3
        cloud.usedBytes = 990_000_000
        show(controller, cloud)

        const notice = await screen.findByRole('alert', {
            name: 'Cloud backup',
        })
        expect(notice).toHaveTextContent(
            'No Cloud backup has succeeded for 3 nights in a row'
        )
        expect(notice).toHaveTextContent(/Save a local backup/)
        expect(screen.queryByText(/storage is almost full/)).toBeNull()
    })

    async function openBackupTime(): Promise<HTMLElement> {
        const change = await screen.findByRole('button', {
            name: 'Change time',
        })
        await waitFor(() => expect(change).toBeEnabled())
        fireEvent.click(change)
        return screen.getByRole('dialog', { name: 'Change backup time' })
    }

    it('shows the backup time, and changes it in a dialog', async () => {
        const { controller, cloud } = home()
        controller.cloudBackup.enabled = true
        show(controller, cloud)
        expect(await screen.findByText('03:30')).toBeVisible()
        expect(screen.queryByLabelText('Backup time')).toBeNull()

        const dialog = within(await openBackupTime())
        const time = dialog.getByLabelText('Backup time')
        expect(time).toHaveValue('03:30')
        fireEvent.change(time, { target: { value: '02:15' } })
        fireEvent.click(dialog.getByRole('button', { name: 'Save time' }))

        expect(await screen.findByText('02:15')).toBeVisible()
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(controller.cloudBackup.backupTime).toBe('02:15')
    })

    it('says why the backup time wasn’t saved, in the dialog, and drops it on Cancel', async () => {
        const { controller, cloud } = home()
        controller.cloudBackup.enabled = true
        show(controller, cloud)
        vi.spyOn(
            FakeTransport.prototype,
            'setCloudBackupTime'
        ).mockRejectedValueOnce(new Error('The Controller is busy.'))

        const dialog = within(await openBackupTime())
        fireEvent.change(dialog.getByLabelText('Backup time'), {
            target: { value: '02:15' },
        })
        fireEvent.click(dialog.getByRole('button', { name: 'Save time' }))
        expect(await dialog.findByRole('alert')).toHaveTextContent(
            'Couldn’t save the backup timeThe Controller is busy.'
        )
        expect(dialog.getByLabelText('Backup time')).toHaveValue('02:15')

        fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.getByText('03:30')).toBeVisible()
        expect(
            within(await openBackupTime()).getByLabelText('Backup time')
        ).toHaveValue('03:30')
    })

    it('explains which Plans include Cloud backup on Community', async () => {
        const { controller, cloud } = home({ plan: 'community' })
        show(controller, cloud)

        expect(await screen.findByText(CLOUD_BACKUP_NEEDS_PLAN)).toBeVisible()
        expect(screen.getByRole('link', { name: 'See Plans' })).toHaveAttribute(
            'href',
            '/plan'
        )
        expect(
            screen.getByRole('switch', { name: 'Cloud backup' })
        ).toBeDisabled()
    })

    it('counts down to deletion when the Plan lapsed', async () => {
        const { controller, cloud } = home()
        cloud.lapsedAt = Date.now() - 2 * 86_400_000
        show(controller, cloud)

        expect(await screen.findByText(/deleted in 28 days/)).toBeVisible()
    })

    it('offers no Back up now once the Plan lapsed, since Nemu’s servers refuse uploads', async () => {
        const { controller, cloud } = home()
        controller.cloudBackup.enabled = true
        cloud.lapsedAt = Date.now() - 2 * 86_400_000
        show(controller, cloud)

        await screen.findByText(/deleted in 28 days/)
        expect(
            screen.getByRole('button', { name: 'Back up now' })
        ).toBeDisabled()
    })

    it('shows the banner after 3 nights without a Cloud backup', async () => {
        const { controller, cloud } = home()
        controller.cloudBackup.enabled = true
        controller.cloudBackupNightsWithoutSuccess = 3
        show(controller, cloud)

        expect(
            await screen.findByRole('alert', { name: 'Cloud backup' })
        ).toHaveTextContent(/3 nights/)
    })
})

describe('Recovery Key', () => {
    it('shows the new Recovery Key once, and says older files need the old one', async () => {
        const { controller, cloud } = home()
        show(controller, cloud)

        fireEvent.click(
            await screen.findByRole('button', {
                name: 'Replace the Recovery Key',
            })
        )
        const dialog = await screen.findByRole('alertdialog')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Replace' }))

        expect(await screen.findByText(/NEW0-KEY0-0001/)).toBeVisible()
        expect(screen.getByText(/still open with the old key/)).toBeVisible()
        fireEvent.click(
            screen.getByRole('button', {
                name: 'I’ve stored my Recovery Key',
            })
        )
        expect(screen.queryByText(/NEW0-KEY0-0001/)).toBeNull()
    })
})
