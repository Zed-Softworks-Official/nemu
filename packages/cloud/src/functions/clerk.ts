import { v } from 'convex/values'
import {
    clerkAccountExists,
    clerkAccountIds,
    clerkStanding,
} from '../lib/clerkApi'
import { planEvent, verifyWebhook } from '../lib/clerkWebhook'
import { reevaluateHomesOf } from '../lib/cloudBackups'
import { forgetAccountHealthPush } from '../lib/healthPush'
import { json, jsonError } from '../lib/http'
import {
    chosenHomes,
    nextPlanValidator,
    type Plan,
    planNow,
    planRow,
    planValidator,
    subscriptionValidator,
} from '../lib/plans'
import { internal } from './_generated/api'
import {
    type ActionCtx,
    httpAction,
    internalAction,
    internalMutation,
    internalQuery,
    type MutationCtx,
} from './_generated/server'

async function deletion(ctx: MutationCtx, accountId: string) {
    return await ctx.db
        .query('deletedAccounts')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
}

export const setAccountPlan = internalMutation({
    args: {
        accountId: v.string(),
        eventAt: v.number(),
        plan: planValidator,
        endsAt: v.optional(v.number()),
        next: v.optional(nextPlanValidator),
        subscription: v.optional(subscriptionValidator),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const { accountId, eventAt } = args
        if (await deletion(ctx, accountId)) return null
        const row = await planRow(ctx, accountId)
        if (row?.eventAt !== undefined && eventAt < row.eventAt) return null
        const next = { ...args, updatedAt: Date.now() }
        if (row) {
            await ctx.db.replace(row._id, next)
        } else {
            await ctx.db.insert('accountPlans', next)
        }
        await reevaluateHomesOf(ctx, accountId)
        if (args.endsAt !== undefined && args.endsAt > Date.now()) {
            await ctx.scheduler.runAt(
                args.endsAt,
                internal.clerk.expireAccountPlan,
                { accountId }
            )
        }
        return null
    },
})

export const expireAccountPlan = internalMutation({
    args: { accountId: v.string() },
    returns: v.null(),
    handler: async (ctx, { accountId }) => {
        const row = await planRow(ctx, accountId)
        if (row?.endsAt === undefined || row.endsAt > Date.now()) return null
        await ctx.db.patch(row._id, {
            plan: row.next?.plan ?? 'community',
            endsAt: undefined,
            next: undefined,
            subscription: row.next?.subscription,
            updatedAt: Date.now(),
        })
        await reevaluateHomesOf(ctx, accountId)
        return null
    },
})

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

export const clerkWebhookHttp = httpAction(async (ctx, req) => {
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
    if (event.kind === 'unknown_plan') {
        // biome-ignore lint/suspicious/noConsole: the only trace of a slug missing from CLERK_PLAN_SLUGS
        console.error('Unknown Clerk plan slug', {
            slug: event.slug,
            svixId: req.headers.get('svix-id'),
        })
        return jsonError(503, 'unknown_plan')
    }

    try {
        if (event.kind === 'plan') {
            await ctx.runMutation(internal.clerk.setAccountPlan, {
                accountId: event.accountId,
                eventAt: event.eventAt,
                ...event.standing,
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

export const storedPlan = internalQuery({
    args: { accountId: v.string() },
    returns: planValidator,
    handler: async (ctx, { accountId }) =>
        planNow(await planRow(ctx, accountId)),
})

export const accountsWithPlans = internalQuery({
    args: {},
    returns: v.array(v.string()),
    handler: async (ctx) =>
        (await ctx.db.query('accountPlans').collect()).map(
            (row) => row.accountId
        ),
})

async function accountsToReconcile(ctx: ActionCtx, accountId?: string) {
    if (accountId !== undefined) {
        return (await clerkAccountExists(accountId))
            ? { accounts: [accountId], missing: [] }
            : { accounts: [], missing: [accountId] }
    }
    const accounts = await clerkAccountIds()
    const known = new Set(accounts)
    const stored: string[] = await ctx.runQuery(
        internal.clerk.accountsWithPlans,
        {}
    )
    return { accounts, missing: stored.filter((id) => !known.has(id)) }
}

export const reconcile = internalAction({
    args: { accountId: v.optional(v.string()) },
    returns: v.object({
        checked: v.number(),
        changed: v.array(
            v.object({
                accountId: v.string(),
                before: planValidator,
                after: planValidator,
            })
        ),
        failed: v.array(v.object({ accountId: v.string(), error: v.string() })),
        missing: v.array(v.string()),
    }),
    handler: async (ctx, args) => {
        const { accounts, missing } = await accountsToReconcile(
            ctx,
            args.accountId
        )
        const changed: Array<{ accountId: string; before: Plan; after: Plan }> =
            []
        const failed: Array<{ accountId: string; error: string }> = []
        for (const accountId of accounts) {
            const eventAt = Date.now()
            try {
                const standing = await clerkStanding(accountId)
                const before: Plan = await ctx.runQuery(
                    internal.clerk.storedPlan,
                    { accountId }
                )
                await ctx.runMutation(internal.clerk.setAccountPlan, {
                    accountId,
                    eventAt,
                    ...standing,
                })
                if (before !== standing.plan) {
                    changed.push({ accountId, before, after: standing.plan })
                }
            } catch (error) {
                failed.push({
                    accountId,
                    error: error instanceof Error ? error.message : 'unknown',
                })
            }
        }
        return { checked: accounts.length, changed, failed, missing }
    },
})
