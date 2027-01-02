import { RELAY_PLAN_REQUIRED_ERROR_CODE } from '@nemu/protocol'
import { signedMembershipProjectionSchema } from '@nemu/protocol/relay-crypto'
import { v } from 'convex/values'
import { requireControllerIdentity } from '../lib/auth'
import { reevaluate } from '../lib/cloudBackups'
import { authedMutation, authedQuery } from '../lib/customFunctions'
import { dropLostHealthPush } from '../lib/healthPush'
import {
    membershipFor,
    publishProjection,
    routesAccessClient,
    signedMembershipProjectionValidator,
} from '../lib/membershipRoutes'
import { mayUseRelay } from '../lib/plans'
import {
    CLEANUP_BATCH_SIZE,
    checkSealedRequest,
    checkSealedToClient,
    RELAY_TTL_MS,
    relayError,
    relayKindValidator,
    relayRateLimiter,
    requestDeleteAt,
    type SealedToClient,
    sealedRequestValidator,
    sealedToClientValidator,
    toSealedRequest,
    toSealedToClient,
} from '../lib/relay'
import { envelopeBytes, MAX_REPORTED_READS, sampleUsage } from '../lib/usage'
import { isCount } from '../lib/values'
import { internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import type { MutationCtx, QueryCtx } from './_generated/server'
import {
    internalMutation,
    internalQuery,
    mutation,
    query,
} from './_generated/server'

function isLive(message: Doc<'relayMessages'>, now: number): boolean {
    return message.deleteAt > now
}

const toClientMessageValidator = v.object({
    _id: v.id('relayMessages'),
    kind: relayKindValidator,
    sealed: sealedToClientValidator,
})

type AuthedCtx = (QueryCtx | MutationCtx) & { identity: { subject: string } }

async function isRoutedTo(
    ctx: AuthedCtx,
    controllerId: string,
    accessClientId: string
): Promise<boolean> {
    return await routesAccessClient(
        ctx,
        controllerId,
        ctx.identity.subject,
        accessClientId
    )
}

async function pendingRequests(
    ctx: QueryCtx,
    controllerId: string
): Promise<Doc<'relayMessages'>[]> {
    const now = Date.now()
    const messages = await ctx.db
        .query('relayMessages')
        .withIndex('by_controller_and_kind', (q) =>
            q.eq('controllerId', controllerId).eq('kind', 'request')
        )
        .collect()
    return messages.filter((message) => isLive(message, now))
}

async function writeToClient(ctx: MutationCtx, input: SealedToClient) {
    const sealed = checkSealedToClient(input)
    const { header } = sealed
    const controller = await ctx.db
        .query('controllers')
        .withIndex('by_controller_id', (q) =>
            q.eq('controllerId', header.controllerId)
        )
        .unique()
    if (!controller) {
        throw new Error('Controller not found')
    }

    const isPush = 'counter' in header
    const bytes = envelopeBytes(sealed)
    if (isPush) {
        await sampleUsage(ctx, header.controllerId, {
            relayPushes: 1,
            relayPushBytes: bytes,
        })
        if (!(await mayUseRelay(ctx, header.controllerId))) return null
    } else {
        await sampleUsage(ctx, header.controllerId, {
            relayResponses: 1,
            relayResponseBytes: bytes,
        })
        const answered = await ctx.db
            .query('relayMessages')
            .withIndex('by_request', (q) =>
                q
                    .eq('controllerId', header.controllerId)
                    .eq('accessClientId', header.accessClientId)
                    .eq('requestId', header.requestId)
            )
            .collect()
        for (const message of answered) {
            if (message.kind === 'request') {
                await ctx.db.delete(message._id)
            }
        }
    }

    return await ctx.db.insert('relayMessages', {
        kind: isPush ? 'push' : 'response',
        controllerId: header.controllerId,
        identityEpoch: header.identityEpoch,
        accessClientId: header.accessClientId,
        requestId: header.requestId,
        ...(isPush ? { counter: header.counter } : {}),
        ciphertext: sealed.ciphertext,
        signature: sealed.signature,
        deleteAt: Date.now() + RELAY_TTL_MS,
    })
}

export const membership = authedQuery({
    args: {
        controllerId: v.string(),
        membershipId: v.string(),
    },
    returns: v.union(signedMembershipProjectionValidator, v.null()),
    handler: async (ctx, args) => {
        return await membershipFor(
            ctx,
            args.controllerId,
            args.membershipId,
            ctx.identity.subject
        )
    },
})

export const publishMembershipInternal = internalMutation({
    args: {
        controllerId: v.string(),
        signed: v.any(),
    },
    returns: v.union(v.literal('stored'), v.literal('stale')),
    handler: async (ctx, args) => {
        const outcome = await publishProjection(
            ctx,
            args.signed,
            args.controllerId
        )
        if (outcome === 'stored') {
            const { accountId } = signedMembershipProjectionSchema.parse(
                args.signed
            ).projection
            await dropLostHealthPush(ctx, args.controllerId, accountId)
            await reevaluate(ctx, args.controllerId)
        }
        return outcome
    },
})

export const send = authedMutation({
    args: {
        sealed: sealedRequestValidator,
    },
    returns: v.id('relayMessages'),
    handler: async (ctx, args) => {
        const sealed = checkSealedRequest(args.sealed)
        const { header } = sealed
        if (
            !(await isRoutedTo(ctx, header.controllerId, header.accessClientId))
        ) {
            throw relayError('no_membership')
        }
        if (!(await mayUseRelay(ctx, header.controllerId))) {
            throw relayError(RELAY_PLAN_REQUIRED_ERROR_CODE)
        }

        const now = Date.now()
        const deleteAt = requestDeleteAt(header.expiresAt, now)
        if (deleteAt <= now) {
            throw relayError('expired')
        }

        await relayRateLimiter.limit(ctx, 'relayPerAccount', {
            key: ctx.identity.subject,
            throws: true,
        })
        await relayRateLimiter.limit(ctx, 'relayPerAccessClient', {
            key: JSON.stringify([header.controllerId, header.accessClientId]),
            throws: true,
        })
        await relayRateLimiter.limit(ctx, 'relayPerController', {
            key: header.controllerId,
            throws: true,
        })
        await sampleUsage(ctx, header.controllerId, {
            relayRequests: 1,
            relayRequestBytes: envelopeBytes(sealed),
        })

        return await ctx.db.insert('relayMessages', {
            kind: 'request',
            ...header,
            enc: sealed.enc,
            ciphertext: sealed.ciphertext,
            signature: sealed.signature,
            deleteAt,
        })
    },
})

export const responses = authedQuery({
    args: {
        controllerId: v.string(),
        accessClientId: v.string(),
        requestIds: v.array(v.string()),
    },
    returns: v.array(toClientMessageValidator),
    handler: async (ctx, args) => {
        if (!(await isRoutedTo(ctx, args.controllerId, args.accessClientId))) {
            return []
        }
        const now = Date.now()
        const results: Array<{
            _id: Doc<'relayMessages'>['_id']
            kind: Doc<'relayMessages'>['kind']
            sealed: SealedToClient
        }> = []
        for (const requestId of args.requestIds) {
            const messages = await ctx.db
                .query('relayMessages')
                .withIndex('by_request', (q) =>
                    q
                        .eq('controllerId', args.controllerId)
                        .eq('accessClientId', args.accessClientId)
                        .eq('requestId', requestId)
                )
                .collect()
            for (const message of messages) {
                if (message.kind === 'request') continue
                if (!isLive(message, now)) continue
                results.push({
                    _id: message._id,
                    kind: message.kind,
                    sealed: toSealedToClient(message),
                })
            }
        }
        return results
    },
})

export const acknowledge = authedMutation({
    args: {
        messageIds: v.array(v.string()),
        reads: v.optional(v.number()),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const routed = new Map<string, boolean>()
        let acknowledged: string | null = null
        for (const rawId of args.messageIds) {
            const messageId = ctx.db.normalizeId('relayMessages', rawId)
            if (!messageId) continue
            const message = await ctx.db.get(messageId)
            if (!message || message.kind === 'request') continue
            const key = JSON.stringify([
                message.controllerId,
                message.accessClientId,
            ])
            let allowed = routed.get(key)
            if (allowed === undefined) {
                allowed = await isRoutedTo(
                    ctx,
                    message.controllerId,
                    message.accessClientId
                )
                routed.set(key, allowed)
            }
            if (allowed) {
                await ctx.db.delete(messageId)
                acknowledged ??= message.controllerId
            }
        }
        if (acknowledged !== null) {
            await sampleUsage(ctx, acknowledged, {
                relayAcknowledgements: 1,
                ...(isCount(args.reads) && args.reads <= MAX_REPORTED_READS
                    ? { relayReads: args.reads }
                    : { relayAcknowledgementsWithoutReads: 1 }),
            })
        }
        return null
    },
})

export const controllerExists = internalQuery({
    args: {
        controllerId: v.string(),
    },
    returns: v.boolean(),
    handler: async (ctx, args) => {
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        return controller !== null
    },
})

export const pendingForController = internalQuery({
    args: {
        controllerId: v.string(),
    },
    returns: v.array(sealedRequestValidator),
    handler: async (ctx, args) => {
        return (await pendingRequests(ctx, args.controllerId)).map(
            toSealedRequest
        )
    },
})

export const pendingForMe = query({
    args: {},
    returns: v.array(sealedRequestValidator),
    handler: async (ctx) => {
        const { controllerId } = await requireControllerIdentity(ctx)
        return (await pendingRequests(ctx, controllerId)).map(toSealedRequest)
    },
})

export const respondAsController = mutation({
    args: {
        sealed: sealedToClientValidator,
    },
    returns: v.union(v.id('relayMessages'), v.null()),
    handler: async (ctx, args) => {
        const { controllerId } = await requireControllerIdentity(ctx)
        if (args.sealed.header.controllerId !== controllerId) {
            throw relayError('wrong_controller')
        }
        return await writeToClient(ctx, args.sealed)
    },
})

export const respondInternal = internalMutation({
    args: {
        controllerId: v.string(),
        sealed: sealedToClientValidator,
    },
    returns: v.union(v.id('relayMessages'), v.null()),
    handler: async (ctx, args) => {
        if (args.sealed.header.controllerId !== args.controllerId) {
            throw relayError('wrong_controller')
        }
        return await writeToClient(ctx, args.sealed)
    },
})

export const cleanup = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        const now = Date.now()
        const expired = await ctx.db
            .query('relayMessages')
            .withIndex('by_delete_at', (q) => q.lte('deleteAt', now))
            .take(CLEANUP_BATCH_SIZE)

        for (const message of expired) {
            await ctx.db.delete(message._id)
        }

        if (expired.length === CLEANUP_BATCH_SIZE) {
            await ctx.scheduler.runAfter(0, internal.relay.cleanup, {})
        }

        return expired.length
    },
})
