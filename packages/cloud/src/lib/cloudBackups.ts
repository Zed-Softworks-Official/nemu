import {
    BACKUP_GRACE_DAYS,
    MIN_BACKUPS_KEPT,
    PLAN_CATALOG,
} from '@nemu/protocol/plans'
import type { Doc } from '../functions/_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../functions/_generated/server'
import {
    coveredHomes,
    type Entitlement,
    homeEntitlement,
    homesOwnedBy,
} from './plans'

const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE

export const GRACE_MS = BACKUP_GRACE_DAYS * DAY

export const GRANT_TTL_MS = 10 * MINUTE

export type CloudBackupErrorCode =
    | 'malformed'
    | 'not_entitled'
    | 'not_opted_in'
    | 'no_current_backup'
    | 'grant_not_found'
    | 'wrong_controller'
    | 'storage_limit'

export async function backupHome(ctx: QueryCtx, controllerId: string) {
    return await ctx.db
        .query('cloudBackupHomes')
        .withIndex('by_controller', (q) => q.eq('controllerId', controllerId))
        .unique()
}

export async function backupsOf(
    ctx: QueryCtx,
    controllerId: string
): Promise<Array<Doc<'cloudBackups'>>> {
    return await ctx.db
        .query('cloudBackups')
        .withIndex('by_controller_and_created_at', (q) =>
            q.eq('controllerId', controllerId)
        )
        .order('desc')
        .collect()
}

export function deleteAt(lapsedAt: number | undefined): number | null {
    return lapsedAt === undefined ? null : lapsedAt + GRACE_MS
}

export type HomeStanding = Entitlement & {
    home: Doc<'cloudBackupHomes'> | null
}

export async function reevaluate(
    ctx: MutationCtx,
    controllerId: string
): Promise<HomeStanding> {
    const entitlement = await homeEntitlement(ctx, controllerId)
    const home = await backupHome(ctx, controllerId)
    if (!home?.optedIn) return { ...entitlement, home }
    const entitled = entitlement.retention > 0
    if (!entitled && home.lapsedAt === undefined) {
        await ctx.db.patch(home._id, { lapsedAt: Date.now() })
    } else if (entitled && home.lapsedAt !== undefined) {
        await ctx.db.patch(home._id, { lapsedAt: undefined })
    }
    return { ...entitlement, home: await ctx.db.get(home._id) }
}

export async function reevaluateHomesOf(ctx: MutationCtx, accountId: string) {
    for (const controllerId of await homesOwnedBy(ctx, accountId)) {
        await reevaluate(ctx, controllerId)
    }
}

const bytesOf = (backups: Array<Doc<'cloudBackups'>>) =>
    backups.reduce((total, backup) => total + backup.bytes, 0)

export async function backupBytes(
    ctx: QueryCtx,
    controllerId: string
): Promise<number> {
    return bytesOf(await backupsOf(ctx, controllerId))
}

export async function accountBackupBytes(
    ctx: QueryCtx,
    accountId: string
): Promise<number> {
    let total = 0
    for (const controllerId of await coveredHomes(ctx, accountId)) {
        const { payer } = await homeEntitlement(ctx, controllerId)
        if (payer === accountId) total += await backupBytes(ctx, controllerId)
    }
    return total
}

export async function homeStorage(
    ctx: QueryCtx,
    controllerId: string,
    { plan, payer }: Pick<Entitlement, 'plan' | 'payer'>
): Promise<{ usedBytes: number; allowedBytes: number }> {
    const { homeBytes, accountBytes } = PLAN_CATALOG[plan]
    const usedBytes = await backupBytes(ctx, controllerId)
    if (payer === null) return { usedBytes, allowedBytes: homeBytes }
    const otherHomes = (await accountBackupBytes(ctx, payer)) - usedBytes
    return {
        usedBytes,
        allowedBytes: Math.max(
            0,
            Math.min(homeBytes, accountBytes - otherHomes)
        ),
    }
}

type Upload = Pick<Doc<'cloudBackups'>, 'createdAt' | 'keyGeneration'>

function neverThinned(
    upload: Upload,
    newestFirst: Array<Doc<'cloudBackups'>>
): Array<Doc<'cloudBackups'>> {
    const current = newestFirst.filter(
        (backup) => backup.keyGeneration >= upload.keyGeneration
    )
    const newer = current.filter(
        (backup) => backup.createdAt > upload.createdAt
    ).length
    return current.slice(
        0,
        Math.min(MIN_BACKUPS_KEPT, Math.max(newer, MIN_BACKUPS_KEPT - 1))
    )
}

export function largestUpload(
    keyGeneration: number,
    newestFirst: Array<Doc<'cloudBackups'>>,
    allowedBytes: number
): number {
    const kept = neverThinned(
        { createdAt: Number.POSITIVE_INFINITY, keyGeneration },
        newestFirst
    )
    return Math.max(0, allowedBytes - bytesOf(kept))
}

export function replacedBy(
    upload: Upload & { bytes: number },
    newestFirst: Array<Doc<'cloudBackups'>>,
    retention: number,
    allowedBytes: number
): Array<Doc<'cloudBackups'>> | null {
    const kept = newestFirst.slice(0, retention - 1)
    const replaced = newestFirst.slice(retention - 1)
    const safe = neverThinned(upload, kept)
    let bytes = upload.bytes + bytesOf(kept)
    for (const backup of kept.reverse()) {
        if (bytes <= allowedBytes) break
        if (safe.includes(backup)) continue
        replaced.push(backup)
        bytes -= backup.bytes
    }
    return bytes <= allowedBytes ? replaced : null
}

export async function deleteFile(
    ctx: MutationCtx,
    storageId: Doc<'cloudBackups'>['storageId']
) {
    if (await ctx.db.system.get('_storage', storageId)) {
        await ctx.storage.delete(storageId)
    }
}

export async function deleteBackup(
    ctx: MutationCtx,
    backup: Doc<'cloudBackups'>
) {
    const grants = await ctx.db
        .query('cloudBackupGrants')
        .withIndex('by_backup', (q) => q.eq('backupId', backup._id))
        .collect()
    for (const grant of grants) await ctx.db.delete(grant._id)
    await deleteFile(ctx, backup.storageId)
    await ctx.db.delete(backup._id)
}

export async function deleteAllBackups(
    ctx: MutationCtx,
    controllerId: string
): Promise<number> {
    const backups = await backupsOf(ctx, controllerId)
    for (const backup of backups) await deleteBackup(ctx, backup)
    return backups.length
}

export function backupView(backup: Doc<'cloudBackups'>) {
    return {
        backupId: backup._id,
        createdAt: backup.createdAt,
        bytes: backup.bytes,
        platformVersion: backup.platformVersion,
        keyGeneration: backup.keyGeneration,
    }
}

export function base64url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '')
}

export async function hashGrantToken(token: string): Promise<string> {
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(token)
    )
    return base64url(new Uint8Array(digest))
}
