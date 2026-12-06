import { createMemoryBackupKeyStore } from '@nemu/controller'
import {
    FakeCloud,
    FakePairingController,
    fakeLocalLinkTo,
} from '@nemu/controller/testing'
import { b64urlEncode, x25519PublicKey } from '@nemu/protocol/relay-crypto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RestoreHome } from './restore-home'

const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)

function base64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes))
}

/** A backup file whose clear header names `controllerId`'s Home. */
function backupFile(
    controllerId: string,
    publicKey: Uint8Array = new Uint8Array(32)
): File {
    const header = new TextEncoder().encode(
        JSON.stringify({
            controllerId,
            keyGeneration: 1,
            createdAt: 1_700_000_000,
            release: { platformVersion: '0.4.0' },
            publicKey: base64(publicKey),
        })
    )
    const bytes = new Uint8Array(12 + header.length + 8)
    bytes.set(new TextEncoder().encode('NEMUHOME'))
    new DataView(bytes.buffer).setUint32(8, header.length)
    bytes.set(header, 12)
    return new File([bytes], 'lake.nemubackup')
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

        // Restoring a Cloud backup reads its progress once a second.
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
})
