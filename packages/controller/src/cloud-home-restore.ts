import { ApiError } from '@nemu/protocol'
import { parseRecoveryKey, type RestoreKey } from '@nemu/protocol/relay-crypto'
import type { BackupKeyStore } from './backup-key.ts'
import {
    type CloudBackup,
    type CloudBackupApi,
    type CloudBackupConvex,
    cloudBackupKeyFor,
    type RestoreHomeFromCloudInput,
    restoreHomeFromCloudBackup,
} from './cloud-backups.ts'
import { type HomeRestoreResult, restoreKeyRefusal } from './home-backups.ts'

export type RestorableCloudBackup = CloudBackup & {
    controllerId: string
    homeName: string
}

export async function listRestorableCloudBackups(cloud: {
    convex: CloudBackupConvex
    api: CloudBackupApi
}): Promise<RestorableCloudBackup[]> {
    const homes = await cloud.convex.query(cloud.api.listMine, {})
    return homes
        .flatMap((home) =>
            home.backups.map((backup) => ({
                ...backup,
                controllerId: home.controllerId,
                homeName: home.name,
            }))
        )
        .sort((a, b) => b.createdAt - a.createdAt)
}

export type RecoveryKeyNeed = 'no_key' | 'invalid' | 'wrong'

export type OwnedHomeRestoreResult =
    | { state: 'restored'; controllerId: string }
    | Extract<HomeRestoreResult, { state: 'failed' }>
    | { state: 'recovery_key_needed'; reason: RecoveryKeyNeed }

export type RestoreOwnedCloudBackupInput = Omit<
    RestoreHomeFromCloudInput,
    'backupId' | 'homeControllerId' | 'key'
> & {
    backup: RestorableCloudBackup
    backupKeyStore: BackupKeyStore
    recoveryKey?: string
}

export async function restoreHomeFromOwnedCloudBackup(
    input: RestoreOwnedCloudBackupInput
): Promise<OwnedHomeRestoreResult> {
    const { backup, backupKeyStore, recoveryKey, ...rest } = input
    let key: RestoreKey
    if (recoveryKey !== undefined) {
        if (!isRecoveryKey(recoveryKey)) {
            return { state: 'recovery_key_needed', reason: 'invalid' }
        }
        key = { recoveryKey }
    } else {
        const stored = await cloudBackupKeyFor(backup, backupKeyStore)
        if (!stored) return { state: 'recovery_key_needed', reason: 'no_key' }
        key = stored
    }
    try {
        const result = await restoreHomeFromCloudBackup({
            ...rest,
            backupId: backup.backupId,
            homeControllerId: backup.controllerId,
            key,
        })
        if (result.state === 'restored') {
            return { state: 'restored', controllerId: backup.controllerId }
        }
        const refused = restoreKeyRefusal(result.code)
        if (refused) return { state: 'recovery_key_needed', reason: refused }
        return result
    } catch (error) {
        const refused =
            error instanceof ApiError ? restoreKeyRefusal(error.code) : null
        if (refused) return { state: 'recovery_key_needed', reason: refused }
        throw error
    }
}

function isRecoveryKey(text: string): boolean {
    try {
        parseRecoveryKey(text)
        return true
    } catch {
        return false
    }
}
