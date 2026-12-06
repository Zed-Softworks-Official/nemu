import type { Doc } from '../functions/_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../functions/_generated/server'
import { type Entitlement, homeEntitlement } from './plans'

// Cloud backups (ADR-0050, NEM-462). Convex keeps a Home's archives while
// an Owner's Plan entitles it, and for 30 days after that lapses. Uploads
// stop at the lapse; listing, grants and downloads keep working until the
// backups are deleted.

const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE

/** How long a lapsed Home's Cloud backups stay restorable. */
export const GRACE_MS = 30 * DAY

/** How long a download grant can be redeemed. */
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

/** The Home's Cloud backups, newest first. */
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

/**
 * Re-evaluates the Home's entitlement now: a Home that lost it starts its
 * grace, and one that has it again leaves it. A Home that is not opted in
 * has no Cloud backups and nothing to lapse.
 */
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

/** Deletes a stored file, if it is still there. */
export async function deleteFile(
    ctx: MutationCtx,
    storageId: Doc<'cloudBackups'>['storageId']
) {
    if (await ctx.db.system.get('_storage', storageId)) {
        await ctx.storage.delete(storageId)
    }
}

/** Deletes one Cloud backup: its row, its archive and its grants. */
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

/** Deletes every Cloud backup of the Home. Returns how many. */
export async function deleteAllBackups(
    ctx: MutationCtx,
    controllerId: string
): Promise<number> {
    const backups = await backupsOf(ctx, controllerId)
    for (const backup of backups) await deleteBackup(ctx, backup)
    return backups.length
}

/** A backup as an Owner sees it. */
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

/** SHA-256 of a grant token, base64url: the only form Convex keeps. */
export async function hashGrantToken(token: string): Promise<string> {
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(token)
    )
    return base64url(new Uint8Array(digest))
}
