import { BACKUP_GRACE_DAYS } from '@nemu/protocol/plans'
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

export async function backupBytes(
    ctx: QueryCtx,
    controllerId: string
): Promise<number> {
    return (await backupsOf(ctx, controllerId)).reduce(
        (total, backup) => total + backup.bytes,
        0
    )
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
