import {
    ApiError,
    type CloudBackupStatus,
    type ConnectionMode,
    PLAN_CATALOG,
    STORAGE_LIMIT_ERROR_CODE,
    UNKNOWN_ACCESS_CLIENT_ERROR_CODE,
} from '@nemu/protocol'
import type {
    CloudBackupApi,
    CloudBackupConvex,
    CloudBackupGrant,
    HomeCloudBackups,
} from './cloud-backups.ts'
import type { ControllerConnection } from './connection.ts'
import { noCloudBackupTitle } from './copy.ts'
import { formatStorage } from './system.ts'

export type BackupEntry = {
    id: string
    createdAt: number
    bytes: number
    platformVersion: string
    keyGeneration: number
    needsOldKey: boolean
} & (
    | { kind: 'cloud' }
    | {
          kind: 'local'
          savedBy: string
      }
)

export type BackupsOverview = {
    entries: BackupEntry[]
    keyGeneration: number | null
    status: CloudBackupStatus | null
    cloud: HomeCloudBackups | null
    cloudError: string | null
}

export type CloudBackupSource = {
    convex: CloudBackupConvex
    api: CloudBackupApi
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

export async function loadBackups(options: {
    connection: ControllerConnection
    controllerId: string
    cloud?: CloudBackupSource | null
}): Promise<BackupsOverview> {
    const { connection, controllerId, cloud } = options
    const [list, status, cloudRead] = await Promise.all([
        connection.listBackups(),
        connection.getCloudBackupStatus().catch((error: unknown) => {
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

export type BackupActions = {
    saveLocalBackup: boolean
    restore: boolean
    replaceRecoveryKey: boolean
    localLinkOnly: string | null
}

const LOCAL_LINK_ONLY_BACKUP_ACTIONS =
    'Saving a backup, restoring and replacing the Recovery Key need the Home network. Open Nemu on a phone or browser at home to use them.'

export function backupActionsOver(mode: ConnectionMode): BackupActions {
    const lan = mode === 'lan'
    return {
        saveLocalBackup: lan,
        restore: lan,
        replaceRecoveryKey: lan,
        localLinkOnly: lan ? null : LOCAL_LINK_ONLY_BACKUP_ACTIONS,
    }
}

export function retentionLabel(kept: number, retention: number): string {
    return `${kept} of ${retention} kept`
}

const STORAGE_WARNING_SHARE = 0.8

export type CloudBackupStorage = { label: string; share: number }

export function cloudBackupStorage(
    cloud: { usedBytes?: number; allowedBytes?: number } | null | undefined
): CloudBackupStorage | null {
    if (cloud?.usedBytes === undefined || !cloud.allowedBytes) return null
    return {
        label: `${formatStorage(cloud.usedBytes)} of ${formatStorage(cloud.allowedBytes)} used`,
        share: cloud.usedBytes / cloud.allowedBytes,
    }
}

export type CloudBackupNotice = {
    tone: 'warning' | 'destructive'
    title: string
    description?: string
}

export function cloudBackupNotices(
    status: Pick<
        CloudBackupStatus,
        'banner' | 'lastBackup' | 'nightsWithoutSuccess'
    > | null,
    storage: CloudBackupStorage | null
): CloudBackupNotice[] {
    const refused = status?.lastBackup?.code === STORAGE_LIMIT_ERROR_CODE
    const notices: CloudBackupNotice[] = []
    if (status && (status.banner || refused)) {
        notices.push({
            tone: 'destructive',
            title: status.banner
                ? noCloudBackupTitle(status.nightsWithoutSuccess)
                : 'The last Cloud backup didn’t fit',
            ...(refused && {
                description:
                    'Earlier Cloud backups are kept. Save a local backup on the Home network.',
            }),
        })
    }
    if (!refused && storage && storage.share >= STORAGE_WARNING_SHARE) {
        notices.push({
            tone: 'warning',
            title:
                storage.share >= 1
                    ? 'Cloud backup storage is full'
                    : 'Cloud backup storage is almost full',
            description: `${storage.label}. New backups replace the oldest.`,
        })
    }
    return notices
}

const ON_A_PAID_PLAN = `on the ${PLAN_CATALOG.supporter.name} or ${PLAN_CATALOG.whale.name} Plan`

export const CLOUD_BACKUP_NEEDS_PLAN = `Cloud backup needs an Owner of this Home ${ON_A_PAID_PLAN}.`

const DAY_MS = 86_400_000

export type CloudBackupPlanState =
    | { kind: 'entitled'; message: string }
    | { kind: 'needsPlan'; message: string }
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
            message: `No Owner of this Home is ${ON_A_PAID_PLAN} any more. Its Cloud backups are deleted in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}: download one or renew before then.`,
        }
    }
    if (cloud.plan === 'community') {
        return { kind: 'needsPlan', message: CLOUD_BACKUP_NEEDS_PLAN }
    }
    return {
        kind: 'entitled',
        message: `Included because an Owner of this Home is on the ${PLAN_CATALOG[cloud.plan].name} Plan.`,
    }
}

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

export async function downloadCloudBackup(
    input: CloudBackupSource & { backupId: string }
): Promise<CloudBackupGrant> {
    return await input.convex.mutation(input.api.downloadGrant, {
        backupId: input.backupId,
    })
}

export async function deleteCloudBackup(
    input: CloudBackupSource & { backupId: string }
): Promise<void> {
    await input.convex.mutation(input.api.remove, { backupId: input.backupId })
}

export function isLastCloudBackup(
    entries: ReadonlyArray<Pick<BackupEntry, 'kind' | 'id'>>,
    backupId: string
): boolean {
    const cloud = entries.filter((entry) => entry.kind === 'cloud')
    return cloud.length === 1 && cloud[0]?.id === backupId
}

export function restoreDroppedThisClient(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === UNKNOWN_ACCESS_CLIENT_ERROR_CODE
    )
}

export const PAIR_AGAIN_AFTER_RESTORE =
    'The Home was restored from a backup taken before this phone or browser was paired, so the restored Home doesn’t know it. Pair it again at home.'

export const OLD_FILES_KEEP_OLD_KEY =
    'Backup files saved before still open with the old key. Delete them if that matters to you.'

export const BACKUP_KEY_CHANGED = {
    title: 'The Home’s Backup key changed',
    description: `New backups use the new key. ${OLD_FILES_KEEP_OLD_KEY}`,
} as const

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
