import { v } from 'convex/values'
import { planEvent, verifyWebhook } from '../lib/clerkWebhook'
import { reevaluate } from '../lib/cloudBackups'
import { json, jsonError } from '../lib/http'
import { homesOwnedBy } from '../lib/plans'
import { internal } from './_generated/api'
import {
    httpAction,
    internalMutation,
    type MutationCtx,
} from './_generated/server'

// Accounts' Plans (NEM-462), from Clerk Billing webhooks. A Plan change
// re-evaluates the Cloud backup entitlement of every Home the Account owns.

async function reevaluateHomesOf(ctx: MutationCtx, accountId: string) {
    for (const controllerId of await homesOwnedBy(ctx, accountId)) {
        await reevaluate(ctx, controllerId)
    }
}

async function planRow(ctx: MutationCtx, accountId: string) {
    return await ctx.db
        .query('accountPlans')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
}

async function deletion(ctx: MutationCtx, accountId: string) {
    return await ctx.db
        .query('deletedAccounts')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
}

/**
 * Sets an Account's Plan, unless the Plan stored, or the Account's
 * deletion, came from a newer event: Svix may deliver a late retry after a
 * newer event.
 */
export const setAccountPlan = internalMutation({
    args: {
        accountId: v.string(),
        /** When Clerk created the event, Unix milliseconds. */
        eventAt: v.number(),
        plan: v.union(
            v.literal('community'),
            v.literal('supporter'),
            v.literal('whale')
        ),
    },
    returns: v.null(),
    handler: async (ctx, { accountId, plan, eventAt }) => {
        const deleted = await deletion(ctx, accountId)
        if (deleted && eventAt < deleted.deletedAt) return null
        const row = await planRow(ctx, accountId)
        if (row?.eventAt !== undefined && eventAt < row.eventAt) return null
        const updatedAt = Date.now()
        if (row) {
            await ctx.db.patch(row._id, { plan, eventAt, updatedAt })
        } else {
            await ctx.db.insert('accountPlans', {
                accountId,
                plan,
                eventAt,
                updatedAt,
            })
        }
        await reevaluateHomesOf(ctx, accountId)
        return null
    },
})

/**
 * Forgets a deleted Account's Plan, keeping only when Clerk deleted it, so
 * a late Plan event from before the deletion is ignored.
 */
export const forgetAccountPlan = internalMutation({
    args: {
        accountId: v.string(),
        /** When Clerk created the deletion event, Unix milliseconds. */
        eventAt: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, { accountId, eventAt }) => {
        const row = await planRow(ctx, accountId)
        if (row) await ctx.db.delete(row._id)
        const deleted = await deletion(ctx, accountId)
        if (!deleted) {
            await ctx.db.insert('deletedAccounts', {
                accountId,
                deletedAt: eventAt,
            })
        } else if (eventAt > deleted.deletedAt) {
            await ctx.db.patch(deleted._id, { deletedAt: eventAt })
        }
        await reevaluateHomesOf(ctx, accountId)
        return null
    },
})

/**
 * How long a deletion is kept: past Svix's retry schedule, which gives up
 * about 28 hours after the first attempt, with room for a manual replay
 * from the Clerk dashboard (NEM-497).
 */
export const DELETION_KEPT_MS = 3 * 24 * 60 * 60 * 1000
const PRUNE_BATCH = 500

/**
 * Forgets deletions older than `DELETION_KEPT_MS`: no Plan event from
 * before them can still arrive. Runs daily, rescheduling itself while more
 * remain.
 */
export const pruneDeletedAccounts = internalMutation({
    args: {},
    returns: v.null(),
    handler: async (ctx) => {
        const expired = await ctx.db
            .query('deletedAccounts')
            .withIndex('by_deleted_at', (q) =>
                q.lt('deletedAt', Date.now() - DELETION_KEPT_MS)
            )
            .take(PRUNE_BATCH)
        for (const row of expired) await ctx.db.delete(row._id)
        if (expired.length === PRUNE_BATCH) {
            await ctx.scheduler.runAfter(
                0,
                internal.clerk.pruneDeletedAccounts,
                {}
            )
        }
        return null
    },
})

/**
 * `POST /clerk/webhook`, from Clerk through Svix. 200 for every verified
 * event, handled or not; 401 `bad_signature`; 503 `not_configured` while
 * `CLERK_WEBHOOK_SECRET` is unset, so Svix retries once it is.
 */
export const clerkWebhookHttp = httpAction(async (ctx, req) => {
    // Read at request time, not through `env`, so a deployment picks up a
    // newly set secret and tests can set one.
    const secret = process.env.CLERK_WEBHOOK_SECRET
    if (!secret) return jsonError(503, 'not_configured')

    const body = await req.text()
    if (!(await verifyWebhook(secret, req.headers, body))) {
        return jsonError(401, 'bad_signature')
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(body)
    } catch {
        return jsonError(400, 'malformed')
    }
    const event = planEvent(parsed)
    if (!event) return jsonError(400, 'malformed')

    try {
        if (event.kind === 'plan') {
            await ctx.runMutation(internal.clerk.setAccountPlan, {
                accountId: event.accountId,
                plan: event.plan,
                eventAt: event.eventAt,
            })
        } else if (event.kind === 'forget') {
            await ctx.runMutation(internal.clerk.forgetAccountPlan, {
                accountId: event.accountId,
                eventAt: event.eventAt,
            })
        }
        return json(200, { ok: true })
    } catch {
        return jsonError(500, 'internal')
    }
})
