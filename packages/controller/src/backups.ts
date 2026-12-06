/**
 * A Home's backups, as Owners see them on the dashboard's Backups page and
 * on mobile (NEM-463). Joins the records Core keeps of local backup files
 * with the Cloud backups Convex keeps, newest first, and says which open
 * only with an older Backup key. Saving, restoring and replacing the
 * Recovery Key need a Local link; `backupActionsOver` says which actions
 * the current link allows. Members see none of it: Core refuses them.
 */
import {
    ApiError,
    type CloudBackupStatus,
    type ConnectionMode,
    UNKNOWN_ACCESS_CLIENT_ERROR_CODE,
} from '@nemu/protocol'
import type {
    CloudBackupApi,
    CloudBackupConvex,
    CloudBackupGrant,
    HomeCloudBackups,
} from './cloud-backups.ts'
import type { ControllerConnection } from './connection.ts'

/** One backup on the Backups page. */
export type BackupEntry = {
    id: string
    /** When it was taken, in ms. */
    createdAt: number
    bytes: number
    /** The Release it was taken on. */
    platformVersion: string
    /** The Backup key generation it is encrypted to. */
    keyGeneration: number
    /**
     * It is under an older Backup key generation than the Home's current
     * one: it opens only with that older key, or the Recovery Key from then.
     */
    needsOldKey: boolean
} & (
    | { kind: 'cloud' }
    | {
          /** A local backup saved as a file; Core keeps only this record. */
          kind: 'local'
          /** The email of the Owner who saved it. */
          savedBy: string
      }
)

export type BackupsOverview = {
    /** Every backup, newest first. */
    entries: BackupEntry[]
    /** The Home's current Backup key generation. */
    keyGeneration: number | null
    /** Cloud backup's settings and Last backup, as Core keeps them. */
    status: CloudBackupStatus | null
    /** What Convex keeps for the Home, or null when it couldn't be asked. */
    cloud: HomeCloudBackups | null
    /** Why Convex couldn't be asked, if it couldn't. */
    cloudError: string | null
}

export type CloudBackupSource = {
    convex: CloudBackupConvex
    api: CloudBackupApi
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * Reads every backup of the Home: the local records and Cloud backup
 * settings from Core, and the Cloud backups from Convex. Works over the
 * Relay too. Throws Core's refusal (`owner_required` for a Member); a
 * Convex failure only leaves `cloud` empty.
 */
export async function loadBackups(options: {
    connection: ControllerConnection
    controllerId: string
    cloud?: CloudBackupSource | null
}): Promise<BackupsOverview> {
    const { connection, controllerId, cloud } = options
    const [list, status, cloudRead] = await Promise.all([
        connection.listBackups(),
        connection.getCloudBackupStatus().catch((error: unknown) => {
            // An older Controller without Cloud backup still lists files.
            if (error instanceof ApiError && error.code === 'owner_required') {
                throw error
            }
            return null
        }),
        cloud
            ? cloud.convex.query(cloud.api.listForHome, { controllerId }).then(
                  (home) => ({ home, error: null }),
                  (error: unknown) => ({
                      home: null,
                      error: message(error),
                  })
              )
            : Promise.resolve({ home: null, error: null }),
    ])
    const current = list.keyGeneration
    const older = (generation: number) =>
        current !== null && generation < current
    const entries: BackupEntry[] = [
        ...list.localBackups.map(
            (record): BackupEntry => ({
                kind: 'local',
                id: record.id,
                createdAt: Date.parse(record.createdAt),
                bytes: record.bytes,
                platformVersion: record.platformVersion,
                keyGeneration: record.keyGeneration,
                needsOldKey: older(record.keyGeneration),
                savedBy: record.savedBy.email,
            })
        ),
        ...(cloudRead.home?.backups ?? []).map(
            (backup): BackupEntry => ({
                kind: 'cloud',
                id: backup.backupId,
                createdAt: backup.createdAt,
                bytes: backup.bytes,
                platformVersion: backup.platformVersion,
                keyGeneration: backup.keyGeneration,
                needsOldKey: older(backup.keyGeneration),
            })
        ),
    ].sort((a, b) => b.createdAt - a.createdAt)
    return {
        entries,
        keyGeneration: current,
        status,
        cloud: cloudRead.home,
        cloudError: cloudRead.error,
    }
}

/** What the backup actions need of the link this client is on. */
export type BackupActions = {
    saveLocalBackup: boolean
    /** Restore from a file or a Cloud backup. */
    restore: boolean
    replaceRecoveryKey: boolean
    /** Why the Local-link-only actions are off, or null when they're on. */
    localLinkOnly: string | null
}

export const LOCAL_LINK_ONLY_BACKUP_ACTIONS =
    'Saving a backup, restoring and replacing the Recovery Key need the Home network. Open Nemu on a device at home to use them.'

/**
 * Which backup actions the link allows. Listing, Back up now, the Cloud
 * backup settings, downloading and deleting work over the Relay too.
 */
export function backupActionsOver(mode: ConnectionMode): BackupActions {
    const lan = mode === 'lan'
    return {
        saveLocalBackup: lan,
        restore: lan,
        replaceRecoveryKey: lan,
        localLinkOnly: lan ? null : LOCAL_LINK_ONLY_BACKUP_ACTIONS,
    }
}

/** Retention as Owners read it: "2 of 2 kept". */
export function retentionLabel(kept: number, retention: number): string {
    return `${kept} of ${retention} kept`
}

const PLAN_NAMES: Record<HomeCloudBackups['plan'], string> = {
    community: 'Community',
    supporter: 'Supporter',
    whale: 'Whale',
}

const DAY_MS = 86_400_000

/** What the Home's Plan means for Cloud backup. */
export type CloudBackupPlanState =
    | { kind: 'entitled'; message: string }
    | { kind: 'needsSupporter'; message: string }
    | { kind: 'lapsed'; daysLeft: number; deleteAt: number; message: string }

export function cloudBackupPlanState(
    cloud: Pick<HomeCloudBackups, 'plan' | 'lapsedAt' | 'deleteAt'>,
    now = Date.now()
): CloudBackupPlanState {
    if (cloud.deleteAt !== null) {
        const daysLeft = Math.max(0, Math.ceil((cloud.deleteAt - now) / DAY_MS))
        return {
            kind: 'lapsed',
            daysLeft,
            deleteAt: cloud.deleteAt,
            message: `No Owner of this Home is on the Supporter or Whale Plan any more. Its Cloud backups are deleted in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}: download one or renew before then.`,
        }
    }
    if (cloud.plan === 'community') {
        return {
            kind: 'needsSupporter',
            message:
                'Cloud backup needs an Owner of this Home on the Supporter or Whale Plan.',
        }
    }
    return {
        kind: 'entitled',
        message: `Included with an Owner's ${PLAN_NAMES[cloud.plan]} Plan.`,
    }
}

/** The Last backup status, in a line. */
export function lastBackupSummary(
    last: CloudBackupStatus['lastBackup']
): string {
    if (!last) return 'No Cloud backup yet'
    const when = new Date(last.at).toLocaleString()
    switch (last.state) {
        case 'succeeded':
            return `Succeeded ${when}`
        case 'skipped':
            return `Skipped: ${last.reason ?? 'the backup did not run'} (${when})`
        case 'failed':
            return `Failed${last.reason ? `: ${last.reason}` : ''} (${when})`
    }
}

/**
 * A one-time link to download a Cloud backup as a file, valid ten minutes.
 * Any browser can use it, so it works away from home.
 */
export async function downloadCloudBackup(
    input: CloudBackupSource & { backupId: string }
): Promise<CloudBackupGrant> {
    return await input.convex.mutation(input.api.downloadGrant, {
        backupId: input.backupId,
    })
}

/** Deletes one Cloud backup. Ask first: `isLastCloudBackup` warns harder. */
export async function deleteCloudBackup(
    input: CloudBackupSource & { backupId: string }
): Promise<void> {
    await input.convex.mutation(input.api.remove, { backupId: input.backupId })
}

/** Whether `backupId` is the Home's only Cloud backup. */
export function isLastCloudBackup(
    entries: ReadonlyArray<Pick<BackupEntry, 'kind' | 'id'>>,
    backupId: string
): boolean {
    const cloud = entries.filter((entry) => entry.kind === 'cloud')
    return cloud.length === 1 && cloud[0]?.id === backupId
}

/**
 * Whether a restore's outcome was refused because the restored Home has
 * never heard of this Access Client: it was paired after the backup was
 * taken. The restore itself went through; pair this device again.
 */
export function restoreDroppedThisClient(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === UNKNOWN_ACCESS_CLIENT_ERROR_CODE
    )
}

export const PAIR_AGAIN_AFTER_RESTORE =
    'The Home was restored from a backup taken before this device was paired, so the restored Home does not know it. Pair this device again at home.'

/** Said wherever the Backup key rotates or the Recovery Key is replaced. */
export const OLD_FILES_KEEP_OLD_KEY =
    'Backup files saved before still open with the old key. Delete them if that matters to you.'

/**
 * The newest Backup key generation this client has seen of each Home, so
 * Settings can say the key changed even when another client changed it.
 */
export interface BackupKeySeenStore {
    load(controllerId: string): number | null
    save(controllerId: string, generation: number): void
}

export function createMemoryBackupKeySeenStore(): BackupKeySeenStore {
    const seen = new Map<string, number>()
    return {
        load: (controllerId) => seen.get(controllerId) ?? null,
        save: (controllerId, generation) => {
            seen.set(controllerId, generation)
        },
    }
}

/**
 * Whether the Home's Backup key generation is newer than the one this
 * client last saw, so older backup files still open only with the old key
 * (`OLD_FILES_KEEP_OLD_KEY`). Records the current generation as seen, so
 * it says so once. False when this client never saw one, and for anyone
 * Core doesn't tell the generation: Members, or an unreachable Home.
 */
export async function backupKeyChangedSinceSeen(options: {
    connection: ControllerConnection
    controllerId: string
    store: BackupKeySeenStore
}): Promise<boolean> {
    const { connection, controllerId, store } = options
    let current: number | null
    try {
        current = (await connection.listBackups()).keyGeneration
    } catch {
        return false
    }
    if (current === null) return false
    const seen = store.load(controllerId)
    if (seen === null || current > seen) store.save(controllerId, current)
    return seen !== null && current > seen
}
