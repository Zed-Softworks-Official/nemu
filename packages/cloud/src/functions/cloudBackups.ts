import { v } from 'convex/values'
import { sessionControllerId } from '../lib/auth'
import {
    backupHome,
    backupsOf,
    backupView,
    base64url,
    type CloudBackupErrorCode,
    deleteAllBackups,
    deleteAt,
    deleteBackup,
    deleteFile,
    GRACE_MS,
    GRANT_TTL_MS,
    hashGrantToken,
    reevaluate,
} from '../lib/cloudBackups'
import { authedMutation, authedQuery } from '../lib/customFunctions'
import { codedError } from '../lib/errors'
import { json, jsonError, readJson, withControllerSession } from '../lib/http'
import { currentEpoch } from '../lib/membershipRoutes'
import { homeEntitlement, homesOwnedBy, isHomeOwner } from '../lib/plans'
import { internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import {
    type ActionCtx,
    httpAction,
    internalMutation,
    internalQuery,
    type MutationCtx,
    type QueryCtx,
} from './_generated/server'

// Cloud backups (ADR-0050, NEM-462). The Controller uploads an archive
// Convex cannot open straight to Convex storage, then records it here;
// Owners list them and hand out one-time download grants. HTTP endpoints
// serve only the Controller their session names, and every refusal is a
// code that never echoes what was sent (ADR-0001).

const refusal = <Code extends CloudBackupErrorCode>(error: Code) => ({ error })

const errorValidator = v.object({
    error: v.union(
        v.literal('malformed'),
        v.literal('not_entitled'),
        v.literal('not_opted_in'),
        v.literal('no_current_backup'),
        v.literal('grant_not_found'),
        v.literal('wrong_controller')
    ),
})

const planValidator = v.union(
    v.literal('community'),
    v.literal('supporter'),
    v.literal('whale')
)

const backupViewValidator = v.object({
    backupId: v.id('cloudBackups'),
    createdAt: v.number(),
    bytes: v.number(),
    platformVersion: v.string(),
    keyGeneration: v.number(),
})

// --- Controller endpoints ---------------------------------------------------

/** `{ on: true }` opts an entitled Home in; `{ on: false }` deletes its backups. */
export const setOptIn = internalMutation({
    args: { controllerId: v.string(), on: v.boolean() },
    returns: v.union(
        v.object({ ok: v.literal(true), deleted: v.optional(v.number()) }),
        errorValidator
    ),
    handler: async (ctx, { controllerId, on }) => {
        const home = await backupHome(ctx, controllerId)
        if (!on) {
            const deleted = await deleteAllBackups(ctx, controllerId)
            if (home) {
                await ctx.db.patch(home._id, {
                    optedIn: false,
                    lapsedAt: undefined,
                })
            }
            return { ok: true as const, deleted }
        }
        const { retention } = await homeEntitlement(ctx, controllerId)
        if (retention === 0) {
            // Re-evaluating keeps the lapse of a Home already opted in.
            await reevaluate(ctx, controllerId)
            return refusal('not_entitled')
        }
        if (home) {
            await ctx.db.patch(home._id, { optedIn: true, lapsedAt: undefined })
        } else {
            await ctx.db.insert('cloudBackupHomes', {
                controllerId,
                optedIn: true,
            })
        }
        return { ok: true as const }
    },
})

/**
 * Re-evaluates the Home's entitlement, recording a lapse or its end, then
 * reports its Cloud backup status. A mutation because of that write.
 */
export const reevaluateAndReport = internalMutation({
    args: { controllerId: v.string() },
    returns: v.object({
        optedIn: v.boolean(),
        plan: planValidator,
        retention: v.number(),
        lapsedAt: v.union(v.number(), v.null()),
        deleteAt: v.union(v.number(), v.null()),
        backups: v.number(),
    }),
    handler: async (ctx, { controllerId }) => {
        const { plan, retention, home } = await reevaluate(ctx, controllerId)
        return {
            optedIn: home?.optedIn ?? false,
            plan,
            retention,
            lapsedAt: home?.lapsedAt ?? null,
            deleteAt: deleteAt(home?.lapsedAt),
            backups: (await backupsOf(ctx, controllerId)).length,
        }
    },
})

/** Refuses a Home that may not upload now, recording a lapse it finds. */
async function uploadRefusal(
    ctx: MutationCtx,
    controllerId: string
): Promise<{ error: CloudBackupErrorCode } | { retention: number }> {
    const { retention, home } = await reevaluate(ctx, controllerId)
    if (!home?.optedIn) return refusal('not_opted_in')
    if (retention === 0) return refusal('not_entitled')
    return { retention }
}

export const uploadUrl = internalMutation({
    args: { controllerId: v.string() },
    returns: v.union(v.object({ uploadUrl: v.string() }), errorValidator),
    handler: async (ctx, { controllerId }) => {
        const allowed = await uploadRefusal(ctx, controllerId)
        if ('error' in allowed) return allowed
        return { uploadUrl: await ctx.storage.generateUploadUrl() }
    },
})

/**
 * Records an uploaded archive as a Cloud backup, then keeps the newest the
 * Plan allows. Retention shrinks only here, after a backup succeeded, and
 * never deletes the one just recorded. Recording the same archive again
 * answers as the first time did.
 *
 * The record names the archive's SHA-256, which only the Home that uploaded
 * it knows: Convex cannot link a storage ID to the upload URL it came
 * through, so this ties the file to its uploader. Nothing is accepted or
 * deleted for a record whose hash does not match.
 */
export const record = internalMutation({
    args: {
        controllerId: v.string(),
        storageId: v.string(),
        /** The archive's SHA-256, base64, as Convex storage records it. */
        sha256: v.string(),
        createdAt: v.number(),
        bytes: v.number(),
        platformVersion: v.string(),
        keyGeneration: v.number(),
    },
    returns: v.union(
        v.object({ backupId: v.id('cloudBackups'), deleted: v.number() }),
        errorValidator
    ),
    handler: async (ctx, args) => {
        const storageId = ctx.db.system.normalizeId('_storage', args.storageId)
        if (!storageId) return refusal('malformed')
        const stored = await ctx.db.system.get('_storage', storageId)
        if (!stored || stored.sha256 !== args.sha256) {
            return refusal('malformed')
        }
        const recorded = await ctx.db
            .query('cloudBackups')
            .withIndex('by_storage', (q) => q.eq('storageId', storageId))
            .unique()
        if (recorded) {
            return recorded.controllerId === args.controllerId
                ? { backupId: recorded._id, deleted: 0 }
                : refusal('malformed')
        }
        if (stored.size !== args.bytes) {
            await deleteFile(ctx, storageId)
            return refusal('malformed')
        }
        const allowed = await uploadRefusal(ctx, args.controllerId)
        if ('error' in allowed) {
            await deleteFile(ctx, storageId)
            return allowed
        }

        const backupId = await ctx.db.insert('cloudBackups', {
            controllerId: args.controllerId,
            createdAt: args.createdAt,
            bytes: args.bytes,
            platformVersion: args.platformVersion,
            keyGeneration: args.keyGeneration,
            storageId,
        })
        const others = (await backupsOf(ctx, args.controllerId)).filter(
            (backup) => backup._id !== backupId
        )
        const expired = others.slice(allowed.retention - 1)
        for (const backup of expired) await deleteBackup(ctx, backup)
        return { backupId, deleted: expired.length }
    },
})

/**
 * Deletes the Home's backups sealed under a Backup key generation older
 * than `keyGeneration`, once one sealed under it or a newer one exists.
 */
export const deleteOlderGenerations = internalMutation({
    args: { controllerId: v.string(), keyGeneration: v.number() },
    returns: v.union(v.object({ deleted: v.number() }), errorValidator),
    handler: async (ctx, { controllerId, keyGeneration }) => {
        const backups = await backupsOf(ctx, controllerId)
        if (!backups.some((backup) => backup.keyGeneration >= keyGeneration)) {
            return refusal('no_current_backup')
        }
        const older = backups.filter(
            (backup) => backup.keyGeneration < keyGeneration
        )
        for (const backup of older) await deleteBackup(ctx, backup)
        return { deleted: older.length }
    },
})

/**
 * Redeems a download grant once. A grant made for a Controller needs that
 * Controller's session; a refused attempt leaves the grant unused.
 */
export const redeemGrant = internalMutation({
    args: {
        tokenHash: v.string(),
        controllerId: v.union(v.string(), v.null()),
    },
    returns: v.union(v.object({ url: v.string() }), errorValidator),
    handler: async (ctx, { tokenHash, controllerId }) => {
        const grant = await ctx.db
            .query('cloudBackupGrants')
            .withIndex('by_token_hash', (q) => q.eq('tokenHash', tokenHash))
            .unique()
        if (!grant || grant.usedAt !== undefined) {
            return refusal('grant_not_found')
        }
        if (grant.expiresAt <= Date.now()) return refusal('grant_not_found')
        if (
            grant.forControllerId !== undefined &&
            grant.forControllerId !== controllerId
        ) {
            return refusal('wrong_controller')
        }
        const backup = await ctx.db.get(grant.backupId)
        const url = backup && (await ctx.storage.getUrl(backup.storageId))
        if (!url) return refusal('grant_not_found')
        await ctx.db.patch(grant._id, { usedAt: Date.now() })
        return { url }
    },
})

/** Re-evaluates one Home's entitlement (a routing projection changed). */
export const reevaluateHome = internalMutation({
    args: { controllerId: v.string() },
    returns: v.null(),
    handler: async (ctx, { controllerId }) => {
        await reevaluate(ctx, controllerId)
        return null
    },
})

const SWEEP_BATCH = 100
const GRANT_CLEANUP_BATCH = 500
const UNRECORDED_BATCH = 200
/**
 * How old an upload no Cloud backup records gets before the sweep deletes
 * it. Core records an upload as soon as it finishes; one still unrecorded
 * after this never will be.
 */
const UNRECORDED_GRACE_MS = 6 * 60 * 60 * 1000

/**
 * The hourly sweep: re-evaluates every Home with a Cloud backup setting,
 * deletes the backups of a Home 30 days after it lapsed, forgets expired
 * grants, and starts [`sweepUnrecorded`]. Reschedules itself while Homes
 * remain.
 */
export const sweep = internalMutation({
    args: { cursor: v.optional(v.union(v.string(), v.null())) },
    returns: v.null(),
    handler: async (ctx, { cursor }) => {
        const page = await ctx.db
            .query('cloudBackupHomes')
            .paginate({ cursor: cursor ?? null, numItems: SWEEP_BATCH })
        for (const row of page.page) {
            const { home } = await reevaluate(ctx, row.controllerId)
            if (
                home?.lapsedAt !== undefined &&
                home.lapsedAt + GRACE_MS <= Date.now()
            ) {
                await deleteAllBackups(ctx, row.controllerId)
            }
        }
        if (!page.isDone) {
            await ctx.scheduler.runAfter(0, internal.cloudBackups.sweep, {
                cursor: page.continueCursor,
            })
        }
        if (cursor === undefined || cursor === null) {
            const expired = await ctx.db
                .query('cloudBackupGrants')
                .withIndex('by_expires_at', (q) =>
                    q.lt('expiresAt', Date.now())
                )
                .take(GRANT_CLEANUP_BATCH)
            for (const grant of expired) await ctx.db.delete(grant._id)
            await ctx.scheduler.runAfter(
                0,
                internal.cloudBackups.sweepUnrecorded,
                {}
            )
        }
        return null
    },
})

/**
 * Deletes uploads no Cloud backup records, once they are older than
 * `UNRECORDED_GRACE_MS` (S4): an upload whose record failed, or whose Core
 * stopped before recording it, would otherwise stay in storage for good.
 * Storage holds nothing but Cloud backup archives. Pages through the older
 * files, rescheduling itself.
 */
export const sweepUnrecorded = internalMutation({
    args: { cursor: v.optional(v.union(v.string(), v.null())) },
    returns: v.null(),
    handler: async (ctx, { cursor }) => {
        const cutoff = Date.now() - UNRECORDED_GRACE_MS
        const page = await ctx.db.system
            .query('_storage')
            .withIndex('by_creation_time', (q) => q.lt('_creationTime', cutoff))
            .paginate({ cursor: cursor ?? null, numItems: UNRECORDED_BATCH })
        for (const file of page.page) {
            const recorded = await ctx.db
                .query('cloudBackups')
                .withIndex('by_storage', (q) => q.eq('storageId', file._id))
                .first()
            if (!recorded) await ctx.storage.delete(file._id)
        }
        if (!page.isDone) {
            await ctx.scheduler.runAfter(
                0,
                internal.cloudBackups.sweepUnrecorded,
                { cursor: page.continueCursor }
            )
        }
        return null
    },
})

const ERROR_STATUS: Record<CloudBackupErrorCode, number> = {
    malformed: 400,
    not_entitled: 403,
    not_opted_in: 403,
    wrong_controller: 403,
    grant_not_found: 404,
    no_current_backup: 409,
}

/** A Controller endpoint whose mutation answers a value or `{ error }`. */
function backupEndpoint(
    run: (
        ctx: ActionCtx,
        controllerId: string,
        body: Record<string, unknown>
    ) => Promise<object | { error: CloudBackupErrorCode }>
) {
    return httpAction(
        withControllerSession(async (ctx, req, controllerId) => {
            const body = (await readJson(req)) ?? {}
            try {
                const result = await run(ctx, controllerId, body)
                if ('error' in result) {
                    return jsonError(ERROR_STATUS[result.error], result.error)
                }
                return json(200, result)
            } catch {
                return jsonError(500, 'internal')
            }
        })
    )
}

const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const MAX_PLATFORM_VERSION_CHARS = 64

/** Body: `{ on: boolean }`. */
export const optInHttp = backupEndpoint(async (ctx, controllerId, body) => {
    if (typeof body.on !== 'boolean') return refusal('malformed')
    return await ctx.runMutation(internal.cloudBackups.setOptIn, {
        controllerId,
        on: body.on,
    })
})

/** Body: `{}`. */
export const statusHttp = backupEndpoint(
    async (ctx, controllerId) =>
        await ctx.runMutation(internal.cloudBackups.reevaluateAndReport, {
            controllerId,
        })
)

/** Body: `{}`. 200 `{ uploadUrl }`, a URL the archive is POSTed to. */
export const uploadUrlHttp = backupEndpoint(
    async (ctx, controllerId) =>
        await ctx.runMutation(internal.cloudBackups.uploadUrl, {
            controllerId,
        })
)

/**
 * Body: `{ storageId, sha256, createdAt, bytes, platformVersion,
 * keyGeneration }`, `sha256` the archive's SHA-256 in base64.
 * 200 `{ backupId, deleted }`.
 */
export const recordHttp = backupEndpoint(async (ctx, controllerId, body) => {
    const {
        storageId,
        sha256,
        createdAt,
        bytes,
        platformVersion,
        keyGeneration,
    } = body
    if (
        typeof storageId !== 'string' ||
        typeof sha256 !== 'string' ||
        !isCount(createdAt) ||
        !isCount(bytes) ||
        typeof platformVersion !== 'string' ||
        platformVersion.length === 0 ||
        platformVersion.length > MAX_PLATFORM_VERSION_CHARS ||
        !isCount(keyGeneration)
    ) {
        return refusal('malformed')
    }
    return await ctx.runMutation(internal.cloudBackups.record, {
        controllerId,
        storageId,
        sha256,
        createdAt,
        bytes,
        platformVersion,
        keyGeneration,
    })
})

/** Body: `{ keyGeneration }`. 200 `{ deleted }`. */
export const deleteOlderGenerationsHttp = backupEndpoint(
    async (ctx, controllerId, body) => {
        if (!isCount(body.keyGeneration)) return refusal('malformed')
        return await ctx.runMutation(
            internal.cloudBackups.deleteOlderGenerations,
            { controllerId, keyGeneration: body.keyGeneration }
        )
    }
)

/**
 * The newest identity epoch a Controller signed a Membership routing
 * projection under, or null for one that never did (NEM-147, P3).
 */
export const identityEpoch = internalQuery({
    args: { controllerId: v.string() },
    returns: v.union(v.number(), v.null()),
    handler: async (ctx, { controllerId }) =>
        await currentEpoch(ctx, controllerId),
})

/**
 * Body: `{ controllerId }`. 200 `{ identityEpoch }`: the epoch the named
 * Controller runs at, by its newest signed projection, or null. A
 * Controller restoring another Controller's backup asks before it starts,
 * so the restored Home moves past the instance it retires even when the
 * backup is older than that instance's last restore. Any Controller session
 * may ask: an epoch only counts a Home's restores, and stating one never
 * retires anyone (see `lib/identityEpoch.ts`).
 */
export const identityEpochHttp = backupEndpoint(
    async (ctx, _controllerId, body) => {
        if (
            typeof body.controllerId !== 'string' ||
            body.controllerId.length > 64
        ) {
            return refusal('malformed')
        }
        const epoch: number | null = await ctx.runQuery(
            internal.cloudBackups.identityEpoch,
            { controllerId: body.controllerId }
        )
        return { identityEpoch: epoch }
    }
)

/**
 * `GET /backups/download?grant=TOKEN`: redeems a grant and redirects to the
 * archive, so the archive never streams through an HTTP action. The token
 * is the credential; a Controller-bound grant also needs that Controller's
 * session.
 */
export const downloadHttp = httpAction(async (ctx, req) => {
    const token = new URL(req.url).searchParams.get('grant')
    if (!token) return jsonError(404, 'grant_not_found')
    try {
        const result: { url: string } | { error: CloudBackupErrorCode } =
            await ctx.runMutation(internal.cloudBackups.redeemGrant, {
                tokenHash: await hashGrantToken(token),
                controllerId: await sessionControllerId(ctx),
            })
        if ('error' in result) {
            return jsonError(ERROR_STATUS[result.error], result.error)
        }
        return new Response(null, {
            status: 302,
            headers: { Location: result.url, 'Cache-Control': 'no-store' },
        })
    } catch {
        return jsonError(500, 'internal')
    }
})

// --- Account functions ------------------------------------------------------

async function requireOwner(
    ctx: QueryCtx,
    controllerId: string,
    accountId: string
) {
    if (!(await isHomeOwner(ctx, controllerId, accountId))) {
        throw codedError('forbidden')
    }
}

async function ownedBackup(
    ctx: QueryCtx,
    backupId: Id<'cloudBackups'>,
    accountId: string
): Promise<Doc<'cloudBackups'>> {
    const backup = await ctx.db.get(backupId)
    if (!backup || !(await isHomeOwner(ctx, backup.controllerId, accountId))) {
        throw codedError('forbidden')
    }
    return backup
}

/** A Home's Cloud backups and setting, for its Owners. */
export const listForHome = authedQuery({
    args: { controllerId: v.string() },
    returns: v.object({
        optedIn: v.boolean(),
        plan: planValidator,
        retention: v.number(),
        lapsedAt: v.union(v.number(), v.null()),
        deleteAt: v.union(v.number(), v.null()),
        backups: v.array(backupViewValidator),
    }),
    handler: async (ctx, { controllerId }) => {
        await requireOwner(ctx, controllerId, ctx.identity.subject)
        const { plan, retention } = await homeEntitlement(ctx, controllerId)
        const home = await backupHome(ctx, controllerId)
        return {
            optedIn: home?.optedIn ?? false,
            plan,
            retention,
            lapsedAt: home?.lapsedAt ?? null,
            deleteAt: deleteAt(home?.lapsedAt),
            backups: (await backupsOf(ctx, controllerId)).map(backupView),
        }
    },
})

/**
 * Every Home the caller owns that has Cloud backups, to restore one onto
 * new hardware.
 */
export const listMine = authedQuery({
    args: {},
    returns: v.array(
        v.object({
            controllerId: v.string(),
            name: v.string(),
            backups: v.array(backupViewValidator),
        })
    ),
    handler: async (ctx) => {
        const homes = []
        for (const controllerId of await homesOwnedBy(
            ctx,
            ctx.identity.subject
        )) {
            const backups = await backupsOf(ctx, controllerId)
            if (backups.length === 0) continue
            const controller = await ctx.db
                .query('controllers')
                .withIndex('by_controller_id', (q) =>
                    q.eq('controllerId', controllerId)
                )
                .unique()
            homes.push({
                controllerId,
                name: controller?.name ?? '',
                backups: backups.map(backupView),
            })
        }
        return homes
    },
})

/**
 * Whether a grant may name this Controller: the backup's own Controller,
 * or an unclaimed one with its Claim window open (Restore a Home onto new
 * hardware).
 */
async function mayReceive(
    ctx: QueryCtx,
    backup: Doc<'cloudBackups'>,
    controllerId: string
): Promise<boolean> {
    const controller = await ctx.db
        .query('controllers')
        .withIndex('by_controller_id', (q) =>
            q.eq('controllerId', controllerId)
        )
        .unique()
    if (!controller) return false
    if (controllerId === backup.controllerId) return true

    const window = await ctx.db
        .query('openClaimWindows')
        .withIndex('by_controller', (q) => q.eq('controllerId', controllerId))
        .unique()
    if (!window || window.expiresAt <= Date.now()) return false
    const epoch = await currentEpoch(ctx, controllerId)
    if (epoch === null) return true
    const active = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_controller_and_epoch', (q) =>
            q.eq('controllerId', controllerId).eq('identityEpoch', epoch)
        )
        .filter((q) => q.eq(q.field('state'), 'active'))
        .first()
    return active === null
}

/**
 * A one-time link to download a Cloud backup, valid for 10 minutes. With
 * `forControllerId`, only that Controller can redeem it.
 */
export const downloadGrant = authedMutation({
    args: {
        backupId: v.id('cloudBackups'),
        forControllerId: v.optional(v.string()),
    },
    returns: v.object({ url: v.string(), expiresAt: v.number() }),
    handler: async (ctx, { backupId, forControllerId }) => {
        const backup = await ownedBackup(ctx, backupId, ctx.identity.subject)
        if (
            forControllerId !== undefined &&
            !(await mayReceive(ctx, backup, forControllerId))
        ) {
            throw codedError('forbidden')
        }
        const site = process.env.CONVEX_SITE_URL
        if (!site) throw codedError('not_configured')

        // Convex seeds a mutation's randomness from fresh OS entropy for each
        // execution and draws it from ChaCha12, a CSPRNG; the seed is only
        // fixed so the execution replays. So the token cannot be predicted
        // (NEM-486).
        const token = base64url(crypto.getRandomValues(new Uint8Array(32)))
        const expiresAt = Date.now() + GRANT_TTL_MS
        await ctx.db.insert('cloudBackupGrants', {
            tokenHash: await hashGrantToken(token),
            backupId,
            ...(forControllerId === undefined ? {} : { forControllerId }),
            expiresAt,
        })
        const url = new URL('/backups/download', site)
        url.searchParams.set('grant', token)
        return { url: url.toString(), expiresAt }
    },
})

/** Deletes one Cloud backup, its archive and its grants. */
export const remove = authedMutation({
    args: { backupId: v.id('cloudBackups') },
    returns: v.null(),
    handler: async (ctx, { backupId }) => {
        await deleteBackup(
            ctx,
            await ownedBackup(ctx, backupId, ctx.identity.subject)
        )
        return null
    },
})
