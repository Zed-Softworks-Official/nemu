import { v } from 'convex/values'
import { requireControllerIdentity } from '../lib/auth'
import { authedMutation, authedQuery } from '../lib/customFunctions'
import { CLEANUP_BATCH_SIZE } from '../lib/relay'
import {
    checkSetupText,
    SETUP_TTL_MS,
    setupError,
    setupRateLimiter,
} from '../lib/setup'
import { internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import type { QueryCtx } from './_generated/server'
import { internalMutation, mutation, query } from './_generated/server'

// Privacy (ADR-0001, ADR-0044): offers and answers are short-lived traffic
// metadata. Nothing here logs them or echoes them in an error.

async function liveSetup(
    ctx: QueryCtx,
    rawId: string
): Promise<Doc<'setupOffers'> | null> {
    const setupId = ctx.db.normalizeId('setupOffers', rawId)
    if (!setupId) return null
    const setup = await ctx.db.get(setupId)
    return setup && setup.deleteAt > Date.now() ? setup : null
}

/**
 * A signed-in Account posts a Local link offer for one Controller. Rate
 * limited per Account and per Controller.
 */
export const postOffer = authedMutation({
    args: {
        controllerId: v.string(),
        offer: v.string(),
    },
    returns: v.id('setupOffers'),
    handler: async (ctx, args) => {
        const offer = checkSetupText(args.offer)
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (!controller) throw setupError('unknown_controller')

        await setupRateLimiter.limit(ctx, 'setupPerAccount', {
            key: ctx.identity.subject,
            throws: true,
        })
        await setupRateLimiter.limit(ctx, 'setupPerController', {
            key: args.controllerId,
            throws: true,
        })

        return await ctx.db.insert('setupOffers', {
            controllerId: args.controllerId,
            accountId: ctx.identity.subject,
            offer,
            deleteAt: Date.now() + SETUP_TTL_MS,
        })
    },
})

/** The poster reads the Controller's answer; null until there is one. */
export const answer = authedQuery({
    args: {
        setupId: v.string(),
    },
    returns: v.union(v.string(), v.null()),
    handler: async (ctx, args) => {
        const setup = await liveSetup(ctx, args.setupId)
        if (!setup || setup.accountId !== ctx.identity.subject) return null
        return setup.answer ?? null
    },
})

/** Subscription target for the Controller: its unanswered offers. */
export const offersForMe = query({
    args: {},
    returns: v.array(
        v.object({ setupId: v.id('setupOffers'), offer: v.string() })
    ),
    handler: async (ctx) => {
        const { controllerId } = await requireControllerIdentity(ctx)
        const now = Date.now()
        const setups = await ctx.db
            .query('setupOffers')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .collect()
        return setups
            .filter((setup) => setup.deleteAt > now && !setup.answer)
            .map((setup) => ({ setupId: setup._id, offer: setup.offer }))
    },
})

/** The Controller answers an offer made to it, once. */
export const answerAsController = mutation({
    args: {
        setupId: v.string(),
        answer: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const { controllerId } = await requireControllerIdentity(ctx)
        const answer = checkSetupText(args.answer)
        const setup = await liveSetup(ctx, args.setupId)
        if (!setup || setup.controllerId !== controllerId) {
            throw setupError('not_found')
        }
        if (setup.answer) throw setupError('answered')
        await ctx.db.patch(setup._id, { answer })
        return null
    },
})

/** Deletes expired offers and answers, in batches. */
export const cleanup = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        const expired = await ctx.db
            .query('setupOffers')
            .withIndex('by_delete_at', (q) => q.lte('deleteAt', Date.now()))
            .take(CLEANUP_BATCH_SIZE)
        for (const setup of expired) {
            await ctx.db.delete(setup._id)
        }
        if (expired.length === CLEANUP_BATCH_SIZE) {
            await ctx.scheduler.runAfter(0, internal.setup.cleanup, {})
        }
        return expired.length
    },
})
