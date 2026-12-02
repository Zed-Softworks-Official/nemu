import { v } from 'convex/values'
import { requireControllerIdentity } from '../lib/auth'
import { authedMutation, authedQuery } from '../lib/customFunctions'
import { normalizeEmail } from '../lib/email'
import { CLEANUP_BATCH_SIZE } from '../lib/relay'
import {
    CLAIM_WINDOW_MS,
    checkSetupText,
    SETUP_TTL_MS,
    setupError,
    setupRateLimiter,
} from '../lib/setup'
import { internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import type { MutationCtx, QueryCtx } from './_generated/server'
import {
    internalMutation,
    internalQuery,
    mutation,
    query,
} from './_generated/server'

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

        const accountEmail = normalizeEmail(ctx.identity.email)
        return await ctx.db.insert('setupOffers', {
            controllerId: args.controllerId,
            accountId: ctx.identity.subject,
            ...(accountEmail && { accountEmail }),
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

/**
 * Subscription target for the Controller: its unanswered offers, each with
 * the poster's identity reference, which Core keys its Local link limit on,
 * and its email, with which Core answers only its Members and invitees.
 */
export const offersForMe = query({
    args: {},
    returns: v.array(
        v.object({
            setupId: v.id('setupOffers'),
            offer: v.string(),
            accountId: v.string(),
            accountEmail: v.optional(v.string()),
        })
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
            .map((setup) => ({
                setupId: setup._id,
                offer: setup.offer,
                accountId: setup.accountId,
                ...(setup.accountEmail && {
                    accountEmail: setup.accountEmail,
                }),
            }))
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

async function claimWindowOf(ctx: MutationCtx, controllerId: string) {
    return await ctx.db
        .query('openClaimWindows')
        .withIndex('by_controller', (q) => q.eq('controllerId', controllerId))
        .unique()
}

/**
 * The Controller reports its Claim window open until `closesAt`, from the
 * public network the HTTP route saw. Convex keeps that network only while
 * the window is open, and never past the Claim window length.
 */
export const openClaimWindow = internalMutation({
    args: {
        controllerId: v.string(),
        publicNetwork: v.string(),
        closesAt: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (!controller) throw setupError('unknown_controller')

        const expiresAt = Math.min(args.closesAt, Date.now() + CLAIM_WINDOW_MS)
        const current = await claimWindowOf(ctx, args.controllerId)
        if (expiresAt <= Date.now()) {
            if (current) await ctx.db.delete(current._id)
            return null
        }
        const window = {
            controllerId: args.controllerId,
            publicNetwork: args.publicNetwork,
            expiresAt,
        }
        if (current) {
            await ctx.db.replace(current._id, window)
        } else {
            await ctx.db.insert('openClaimWindows', window)
        }
        return null
    },
})

/** The Controller reports its Claim window closed; its network is deleted. */
export const closeClaimWindow = internalMutation({
    args: {
        controllerId: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const current = await claimWindowOf(ctx, args.controllerId)
        if (current) await ctx.db.delete(current._id)
        return null
    },
})

/** Controllers whose Claim window is open on one public network. */
export const controllersOnNetwork = internalQuery({
    args: {
        publicNetwork: v.string(),
    },
    returns: v.array(v.object({ controllerId: v.string(), name: v.string() })),
    handler: async (ctx, args) => {
        const now = Date.now()
        const windows = await ctx.db
            .query('openClaimWindows')
            .withIndex('by_public_network', (q) =>
                q.eq('publicNetwork', args.publicNetwork)
            )
            .collect()
        const listed: Array<{ controllerId: string; name: string }> = []
        for (const window of windows) {
            if (window.expiresAt <= now) continue
            const controller = await ctx.db
                .query('controllers')
                .withIndex('by_controller_id', (q) =>
                    q.eq('controllerId', window.controllerId)
                )
                .unique()
            if (controller) {
                listed.push({
                    controllerId: controller.controllerId,
                    name: controller.name,
                })
            }
        }
        return listed
    },
})

/**
 * Deletes expired offers, answers and Claim windows, in batches, and
 * reschedules itself while a batch comes back full.
 */
export const cleanup = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        const now = Date.now()
        const offers = await ctx.db
            .query('setupOffers')
            .withIndex('by_delete_at', (q) => q.lte('deleteAt', now))
            .take(CLEANUP_BATCH_SIZE)
        const windows = await ctx.db
            .query('openClaimWindows')
            .withIndex('by_expires_at', (q) => q.lte('expiresAt', now))
            .take(CLEANUP_BATCH_SIZE)
        for (const row of [...offers, ...windows]) {
            await ctx.db.delete(row._id)
        }
        if (
            offers.length === CLEANUP_BATCH_SIZE ||
            windows.length === CLEANUP_BATCH_SIZE
        ) {
            await ctx.scheduler.runAfter(0, internal.setup.cleanup, {})
        }
        return offers.length + windows.length
    },
})
