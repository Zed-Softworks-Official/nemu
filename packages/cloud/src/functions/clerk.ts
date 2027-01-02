import { v } from 'convex/values'
import { forgetCustomer, logBillingFailure } from '../lib/billing'
import { reevaluateHomesOf } from '../lib/cloudBackups'
import { forgetAccountHealthPush } from '../lib/healthPush'
import { json, jsonError } from '../lib/http'
import { accountDeletion, chosenHomes, planRow } from '../lib/plans'
import { hasPolar } from '../lib/polar'
import { isCount, isRecord } from '../lib/values'
import { verifyWebhook } from '../lib/webhook'
import { internal } from './_generated/api'
import {
    httpAction,
    internalMutation,
    internalQuery,
} from './_generated/server'

export const forgetAccountPlan = internalMutation({
    args: {
        accountId: v.string(),
        eventAt: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, { accountId, eventAt }) => {
        const row = await planRow(ctx, accountId)
        if (row) await ctx.db.delete(row._id)
        for (const chosen of await chosenHomes(ctx, accountId)) {
            await ctx.db.delete(chosen._id)
        }
        await forgetAccountHealthPush(ctx, accountId)
        const deleted = await accountDeletion(ctx, accountId)
        if (!deleted) {
            await ctx.db.insert('deletedAccounts', {
                accountId,
                deletedAt: eventAt,
                ...(hasPolar() ? { polarPending: true } : {}),
            })
        } else if (eventAt > deleted.deletedAt) {
            await ctx.db.patch(deleted._id, { deletedAt: eventAt })
        }
        await reevaluateHomesOf(ctx, accountId)
        return null
    },
})

export const customerForgotten = internalMutation({
    args: { accountId: v.string() },
    returns: v.null(),
    handler: async (ctx, { accountId }) => {
        const deleted = await accountDeletion(ctx, accountId)
        if (deleted?.polarPending) {
            await ctx.db.patch(deleted._id, { polarPending: undefined })
        }
        return null
    },
})

export const isDeleted = internalQuery({
    args: { accountId: v.string() },
    returns: v.boolean(),
    handler: async (ctx, { accountId }) =>
        (await accountDeletion(ctx, accountId)) !== null,
})

export const accountsToForget = internalQuery({
    args: {},
    returns: v.array(v.string()),
    handler: async (ctx) =>
        (await ctx.db.query('deletedAccounts').collect())
            .filter((row) => row.polarPending)
            .map((row) => row.accountId),
})

export const DELETION_KEPT_MS = 3 * 24 * 60 * 60 * 1000
const PRUNE_BATCH = 500

export const pruneDeletedAccounts = internalMutation({
    args: {},
    returns: v.null(),
    handler: async (ctx) => {
        const expired = await ctx.db
            .query('deletedAccounts')
            .withIndex('by_deleted_at', (q) =>
                q.lt('deletedAt', Date.now() - DELETION_KEPT_MS)
            )
            .filter((q) => q.eq(q.field('polarPending'), undefined))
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

type ClerkEvent =
    | { kind: 'deleted'; accountId: string; deletedAt: number }
    | { kind: 'ignored' }

function clerkEvent(body: string): ClerkEvent | null {
    let event: unknown
    try {
        event = JSON.parse(body)
    } catch {
        return null
    }
    if (!isRecord(event) || typeof event.type !== 'string') return null
    if (event.type !== 'user.deleted') return { kind: 'ignored' }
    return isRecord(event.data) &&
        typeof event.data.id === 'string' &&
        isCount(event.timestamp)
        ? {
              kind: 'deleted',
              accountId: event.data.id,
              deletedAt: event.timestamp,
          }
        : null
}

export const clerkWebhookHttp = httpAction(async (ctx, req) => {
    const secret = process.env.CLERK_WEBHOOK_SECRET
    if (!secret) return jsonError(503, 'not_configured')

    const body = await req.text()
    if (!(await verifyWebhook('svix', secret, req.headers, body))) {
        return jsonError(401, 'bad_signature')
    }
    const event = clerkEvent(body)
    if (!event) return jsonError(400, 'malformed')
    if (event.kind === 'ignored') return json(200, { ok: true })

    const { accountId, deletedAt } = event
    try {
        await ctx.runMutation(internal.clerk.forgetAccountPlan, {
            accountId,
            eventAt: deletedAt,
        })
        if (hasPolar()) await forgetCustomer(ctx, accountId)
        return json(200, { ok: true })
    } catch (error) {
        logBillingFailure(error)
        return jsonError(500, 'internal')
    }
})
