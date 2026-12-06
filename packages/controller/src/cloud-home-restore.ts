/**
 * Restore a Home onto new hardware from an Owner's device (NEM-464,
 * ADR-0050): the Owner picks a Cloud backup of a Home they own, the
 * unclaimed Controller downloads it with a one-time grant, and the key that
 * opens it is the Backup key this device keeps for that generation, or else
 * the Recovery Key the Owner types. Builds on `restoreHomeFromCloudBackup`.
 */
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
import type { HomeRestoreResult } from './home-backups.ts'

/** A Cloud backup of a Home the signed-in Account owns. */
export type RestorableCloudBackup = CloudBackup & {
    /** The Home it belongs to, which the restored Controller becomes. */
    controllerId: string
    homeName: string
}

/**
 * The Cloud backups of every Home the signed-in Account owns, newest
 * first (`cloudBackups:listMine`).
 */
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

/**
 * Why the Recovery Key is needed: this device keeps no Backup key of the
 * backup's generation (`no_key`), the one typed isn't a Recovery Key
 * (`invalid`), or the Controller found it doesn't open the backup
 * (`wrong`).
 */
export type RecoveryKeyNeed = 'no_key' | 'invalid' | 'wrong'

/**
 * How it ended. Once `restored`, the Home is back on the new Controller
 * under its own `controllerId`; an Access Client paired after the backup
 * was taken doesn't exist there and must pair again.
 */
export type OwnedHomeRestoreResult =
    | { state: 'restored'; controllerId: string }
    | Extract<HomeRestoreResult, { state: 'failed' }>
    | { state: 'recovery_key_needed'; reason: RecoveryKeyNeed }

export type RestoreOwnedCloudBackupInput = Omit<
    RestoreHomeFromCloudInput,
    'backupId' | 'key'
> & {
    backup: RestorableCloudBackup
    /** This device's Backup keys; see `syncBackupKey`. */
    backupKeyStore: BackupKeyStore
    /** What the Owner typed, when asked for the Recovery Key. */
    recoveryKey?: string
}

/** Refusals that mean the key given doesn't open the backup. */
const WRONG_KEY_CODES = new Set([
    'wrong_backup_key',
    'wrong_recovery_key',
    'backup_key_required',
])

/**
 * Restores `backup` onto the unclaimed Controller `controllerId`, with the
 * Recovery Key when one is given, or else this device's Backup key of the
 * backup's generation. With neither, or with text that isn't a Recovery
 * Key, it resolves `recovery_key_needed` before asking for anything. Ask the Owner to confirm the old Controller is
 * retired first.
 */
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
            key,
        })
        if (result.state === 'restored') {
            return { state: 'restored', controllerId: backup.controllerId }
        }
        if (WRONG_KEY_CODES.has(result.code)) {
            return { state: 'recovery_key_needed', reason: 'wrong' }
        }
        return result
    } catch (error) {
        if (error instanceof ApiError && WRONG_KEY_CODES.has(error.code)) {
            return { state: 'recovery_key_needed', reason: 'wrong' }
        }
        if (
            error instanceof ApiError &&
            error.code === 'invalid_recovery_key'
        ) {
            return { state: 'recovery_key_needed', reason: 'invalid' }
        }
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
