import { createMemoryBackupKeyStore } from '@nemu/controller'
import {
    FakeCloud,
    FakePairingController,
    fakeBackupFile,
    fakeLocalLinkTo,
} from '@nemu/controller/testing'
import { b64urlEncode, x25519PublicKey } from '@nemu/protocol/relay-crypto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RestoreHome } from './restore-home'

const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)

function backupFile(
    controllerId: string,
    publicKey: Uint8Array = new Uint8Array(32)
): File {
    return new File(
        [fakeBackupFile({ controllerId, publicKey })],
        'lake.nemubackup'
    )
}

function setup(options?: { cloud?: FakeCloud }) {
    const cloud = options?.cloud ?? new FakeCloud({ plan: 'supporter' })
    const pairing = new FakePairingController({ cloud })
    const onRestored = vi.fn<(controllerId: string) => void>()
    const backupKeyStore = createMemoryBackupKeyStore()
    render(
        <RestoreHome
            backupKeyStore={backupKeyStore}
            cloud={{ convex: cloud.convex, api: cloud.api }}
            controllerId={pairing.controllerId}
            onCancel={() => {}}
            onRestored={onRestored}
            openLink={fakeLocalLinkTo(pairing)}
        />
    )
    return { cloud, pairing, onRestored, backupKeyStore }
}

function confirmRetired() {
    fireEvent.click(screen.getByRole('checkbox', { name: /turned off/ }))
}

describe('Restore a Home', () => {
    it('restores a file with the Recovery Key once the Owner confirms the old controller is retired', async () => {
        const { pairing, onRestored } = setup()

        fireEvent.change(screen.getByLabelText('Backup file'), {
            target: { files: [backupFile('lake')] },
        })
        const restore = await screen.findByRole('button', {
            name: 'Restore this Home',
        })
        fireEvent.change(screen.getByLabelText('Recovery Key'), {
            target: { value: RECOVERY_KEY },
        })
        expect(restore).toBeDisabled()
        confirmRetired()
        fireEvent.click(restore)

        await waitFor(() => expect(onRestored).toHaveBeenCalledWith('lake'))
        expect(pairing.homeRestores).toHaveLength(1)
        expect(pairing.homeRestores[0]?.key).toEqual({
            recoveryKey: RECOVERY_KEY,
        })
    })

    it('uses the Backup key this browser holds, without asking for the Recovery Key', async () => {
        const { pairing, onRestored, backupKeyStore } = setup()
        const privateKey = crypto.getRandomValues(new Uint8Array(32))
        await backupKeyStore.save('lake', { generation: 1, privateKey })

        fireEvent.change(screen.getByLabelText('Backup file'), {
            target: {
                files: [backupFile('lake', x25519PublicKey(privateKey))],
            },
        })
        expect(
            await screen.findByText(/This browser holds the key/)
        ).toBeInTheDocument()
        expect(screen.queryByLabelText('Recovery Key')).toBeNull()
        confirmRetired()
        fireEvent.click(
            screen.getByRole('button', { name: 'Restore this Home' })
        )

        await waitFor(() => expect(onRestored).toHaveBeenCalledWith('lake'))
        const key = pairing.homeRestores[0]?.key
        expect(key && 'backupKey' in key && b64urlEncode(key.backupKey)).toBe(
            b64urlEncode(privateKey)
        )
    })

    it('restores a Cloud backup of a Home the Owner owns', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const backupId = cloud.store('lake', new Uint8Array(16))
        const { pairing, onRestored } = setup({ cloud })

        fireEvent.click(await screen.findByRole('radio', { name: /lake/ }))
        fireEvent.change(await screen.findByLabelText('Recovery Key'), {
            target: { value: RECOVERY_KEY },
        })
        confirmRetired()
        fireEvent.click(
            screen.getByRole('button', { name: 'Restore this Home' })
        )

        await waitFor(() => expect(onRestored).toHaveBeenCalledWith('lake'), {
            timeout: 5_000,
        })
        expect(cloud.grants).toEqual([
            {
                backupId,
                forControllerId: pairing.controllerId,
                redeemedBy: pairing.controllerId,
            },
        ])
    })

    it('says when the Cloud backups can’t be listed, and lists them on request', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        cloud.store('lake', new Uint8Array(16))
        const query = vi
            .spyOn(cloud.convex, 'query')
            .mockRejectedValueOnce(new Error('offline'))
        setup({ cloud })

        expect(
            await screen.findByText('Couldn’t list your Cloud backups')
        ).toBeInTheDocument()
        expect(
            screen.queryByText('None of your Homes has a Cloud backup.')
        ).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(
            await screen.findByRole('radio', { name: /lake/ })
        ).toBeInTheDocument()
        expect(query).toHaveBeenCalledTimes(2)
    })

    it('offers the newer Release a backup needs', async () => {
        const { pairing, onRestored } = setup()
        pairing.homeRestoreAnswer = {
            refuse: 'backup_newer_release',
            platformVersion: '0.9.0',
        }

        fireEvent.change(screen.getByLabelText('Backup file'), {
            target: { files: [backupFile('lake')] },
        })
        fireEvent.change(await screen.findByLabelText('Recovery Key'), {
            target: { value: RECOVERY_KEY },
        })
        confirmRetired()
        fireEvent.click(
            screen.getByRole('button', { name: 'Restore this Home' })
        )

        expect(await screen.findByRole('alert')).toHaveTextContent(/0\.9\.0/)
        expect(onRestored).not.toHaveBeenCalled()
    })

    it('says why a file couldn’t be read, and offers no restore', async () => {
        setup()
        const file = backupFile('lake')
        file.arrayBuffer = () =>
            Promise.reject(new Error('The file is no longer there'))

        fireEvent.change(screen.getByLabelText('Backup file'), {
            target: { files: [file] },
        })

        const notice = await screen.findByRole('alert')
        expect(notice).toHaveTextContent(/Couldn’t read lake\.nemubackup/)
        expect(notice).toHaveTextContent(/The file is no longer there/)
        expect(screen.queryByLabelText('Recovery Key')).toBeNull()
        expect(
            screen.getByRole('button', { name: 'Restore this Home' })
        ).toBeDisabled()
    })

    for (const from of ['file', 'cloud'] as const) {
        it(`takes the Recovery Key when the key for a ${from} backup can’t be looked up`, async () => {
            const cloud = new FakeCloud({ plan: 'supporter' })
            cloud.store('lake', new Uint8Array(16))
            const { backupKeyStore } = setup({ cloud })
            backupKeyStore.load = () =>
                Promise.reject(new Error('The database is locked'))

            if (from === 'file') {
                fireEvent.change(screen.getByLabelText('Backup file'), {
                    target: { files: [backupFile('lake')] },
                })
            } else {
                fireEvent.click(
                    await screen.findByRole('radio', { name: /lake/ })
                )
            }

            expect(
                await screen.findByText(
                    'Couldn’t look up this browser’s key for the backup'
                )
            ).toBeInTheDocument()
            expect(
                screen.queryByText(/This browser doesn’t hold the key/)
            ).toBeNull()
            expect(screen.getByLabelText('Recovery Key')).toBeEnabled()
        })
    }

    it('forgets the chosen file when the file dialog is cancelled', async () => {
        setup()
        const input = screen.getByLabelText('Backup file')
        fireEvent.change(input, { target: { files: [backupFile('lake')] } })
        await screen.findByLabelText('Recovery Key')

        fireEvent.change(input, { target: { files: [] } })

        expect(screen.queryByLabelText('Recovery Key')).toBeNull()
        expect(
            screen.getByRole('button', { name: 'Restore this Home' })
        ).toBeDisabled()
    })
})
