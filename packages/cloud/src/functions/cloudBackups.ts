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
    type HomeStanding,
    hashGrantToken,
    homeStorage,
    largestUpload,
    reevaluate,
    replacedBy,
} from '../lib/cloudBackups'
import { authedMutation, authedQuery } from '../lib/customFunctions'
import { codedError } from '../lib/errors'
import { json, jsonError, readJson, withControllerSession } from '../lib/http'
import { currentEpoch } from '../lib/membershipRoutes'
import {
    homeEntitlement,
    homesOwnedBy,
    isHomeOwner,
    planValidator,
} from '../lib/plans'
import { rollout } from '../lib/rollout'
import { countUsage } from '../lib/usage'
import { isCount } from '../lib/values'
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

const refusal = <Code extends CloudBackupErrorCode>(error: Code) => ({ error })

const errorValidator = v.object({
    error: v.union(
        v.literal('malformed'),
        v.literal('not_entitled'),
        v.literal('not_opted_in'),
        v.literal('no_current_backup'),
        v.literal('grant_not_found'),
        v.literal('wrong_controller'),
        v.literal('storage_limit')
    ),
})

const backupViewValidator = v.object({
    backupId: v.id('cloudBackups'),
    createdAt: v.number(),
    bytes: v.number(),
    platformVersion: v.string(),
    keyGeneration: v.number(),
})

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

export const reevaluateAndReport = internalMutation({
    args: { controllerId: v.string() },
    returns: v.object({
        optedIn: v.boolean(),
        plan: planValidator,
        retention: v.number(),
        lapsedAt: v.union(v.number(), v.null()),
        deleteAt: v.union(v.number(), v.null()),
        backups: v.number(),
        usedBytes: v.number(),
        allowedBytes: v.number(),
    }),
    handler: async (ctx, { controllerId }) => {
        const standing = await reevaluate(ctx, controllerId)
        const { plan, retention, home } = standing
        return {
            ...(await homeStorage(ctx, controllerId, standing)),
            optedIn: home?.optedIn ?? false,
            plan,
            retention,
            lapsedAt: home?.lapsedAt ?? null,
            deleteAt: deleteAt(home?.lapsedAt),
            backups: (await backupsOf(ctx, controllerId)).length,
        }
    },
})

async function uploadRefusal(
    ctx: MutationCtx,
    controllerId: string
): Promise<{ error: CloudBackupErrorCode } | HomeStanding> {
    const standing = await reevaluate(ctx, controllerId)
    if (!standing.home?.optedIn) return refusal('not_opted_in')
    if (standing.retention === 0) return refusal('not_entitled')
    return standing
}

async function enforcedBytes(
    ctx: QueryCtx,
    controllerId: string,
    standing: HomeStanding
): Promise<number> {
    if (!rollout().enforceStorage) return Number.POSITIVE_INFINITY
    return (await homeStorage(ctx, controllerId, standing)).allowedBytes
}

export const uploadUrl = internalMutation({
    args: { controllerId: v.string(), keyGeneration: v.optional(v.number()) },
    returns: v.union(
        v.object({
            uploadUrl: v.string(),
            remainingBytes: v.optional(v.number()),
        }),
        errorValidator
    ),
    handler: async (ctx, { controllerId, keyGeneration }) => {
        const allowed = await uploadRefusal(ctx, controllerId)
        if ('error' in allowed) return allowed
        const uploadUrl = await ctx.storage.generateUploadUrl()
        if (keyGeneration === undefined || !rollout().enforceStorage) {
            return { uploadUrl }
        }
        return {
            uploadUrl,
            remainingBytes: largestUpload(
                keyGeneration,
                await backupsOf(ctx, controllerId),
                await enforcedBytes(ctx, controllerId, allowed)
            ),
        }
    },
})

export const record = internalMutation({
    args: {
        controllerId: v.string(),
        storageId: v.string(),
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

        const upload = {
            createdAt: args.createdAt,
            bytes: stored.size,
            keyGeneration: args.keyGeneration,
        }
        const replaced = replacedBy(
            upload,
            await backupsOf(ctx, args.controllerId),
            allowed.retention,
            await enforcedBytes(ctx, args.controllerId, allowed)
        )
        if (!replaced) {
            await deleteFile(ctx, storageId)
            return refusal('storage_limit')
        }
        const backupId = await ctx.db.insert('cloudBackups', {
            ...upload,
            controllerId: args.controllerId,
            platformVersion: args.platformVersion,
            storageId,
        })
        await countUsage(ctx, args.controllerId, {
            backupUploads: 1,
            backupUploadBytes: stored.size,
        })
        for (const backup of replaced) await deleteBackup(ctx, backup)
        return { backupId, deleted: replaced.length }
    },
})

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
        await countUsage(ctx, backup.controllerId, {
            backupDownloads: 1,
            backupDownloadBytes: backup.bytes,
        })
        return { url }
    },
})

const SWEEP_BATCH = 100
const GRANT_CLEANUP_BATCH = 500
const UNRECORDED_BATCH = 200
const UNRECORDED_GRACE_MS = 6 * 60 * 60 * 1000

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
    storage_limit: 413,
}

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

const MAX_PLATFORM_VERSION_CHARS = 64

export const optInHttp = backupEndpoint(async (ctx, controllerId, body) => {
    if (typeof body.on !== 'boolean') return refusal('malformed')
    return await ctx.runMutation(internal.cloudBackups.setOptIn, {
        controllerId,
        on: body.on,
    })
})

export const statusHttp = backupEndpoint(
    async (ctx, controllerId) =>
        await ctx.runMutation(internal.cloudBackups.reevaluateAndReport, {
            controllerId,
        })
)

export const uploadUrlHttp = backupEndpoint(
    async (ctx, controllerId, { keyGeneration }) => {
        if (keyGeneration !== undefined && !isCount(keyGeneration)) {
            return refusal('malformed')
        }
        return await ctx.runMutation(internal.cloudBackups.uploadUrl, {
            controllerId,
            ...(keyGeneration === undefined ? {} : { keyGeneration }),
        })
    }
)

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

export const deleteOlderGenerationsHttp = backupEndpoint(
    async (ctx, controllerId, body) => {
        if (!isCount(body.keyGeneration)) return refusal('malformed')
        return await ctx.runMutation(
            internal.cloudBackups.deleteOlderGenerations,
            { controllerId, keyGeneration: body.keyGeneration }
        )
    }
)

export const identityEpoch = internalQuery({
    args: { controllerId: v.string() },
    returns: v.union(v.number(), v.null()),
    handler: async (ctx, { controllerId }) =>
        await currentEpoch(ctx, controllerId),
})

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

export const listForHome = authedQuery({
    args: { controllerId: v.string() },
    returns: v.object({
        optedIn: v.boolean(),
        plan: planValidator,
        retention: v.number(),
        lapsedAt: v.union(v.number(), v.null()),
        deleteAt: v.union(v.number(), v.null()),
        usedBytes: v.number(),
        allowedBytes: v.number(),
        backups: v.array(backupViewValidator),
    }),
    handler: async (ctx, { controllerId }) => {
        await requireOwner(ctx, controllerId, ctx.identity.subject)
        const entitlement = await homeEntitlement(ctx, controllerId)
        const { plan, retention } = entitlement
        const home = await backupHome(ctx, controllerId)
        return {
            ...(await homeStorage(ctx, controllerId, entitlement)),
            optedIn: home?.optedIn ?? false,
            plan,
            retention,
            lapsedAt: home?.lapsedAt ?? null,
            deleteAt: deleteAt(home?.lapsedAt),
            backups: (await backupsOf(ctx, controllerId)).map(backupView),
        }
    },
})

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

        const token = base64url(crypto.getRandomValues(new Uint8Array(32)))
        const expiresAt = Date.now() + GRANT_TTL_MS
        await ctx.db.insert('cloudBackupGrants', {
            tokenHash: await hashGrantToken(token),
            backupId,
            ...(forControllerId === undefined ? {} : { forControllerId }),
            expiresAt,
        })
        await countUsage(ctx, backup.controllerId, {
            backupDownloadsOffered: 1,
        })
        const url = new URL('/backups/download', site)
        url.searchParams.set('grant', token)
        return { url: url.toString(), expiresAt }
    },
})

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
