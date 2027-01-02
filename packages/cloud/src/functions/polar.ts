import { v } from 'convex/values'
import { z } from 'zod'
import {
    logBillingFailure,
    MisconfiguredProduct,
    syncAccount,
} from '../lib/billing'
import { json, jsonError } from '../lib/http'
import { type Plan, planValidator } from '../lib/plans'
import {
    accountsSubscribedTo,
    hasPolar,
    isNemuProduct,
    nemuProducts,
    PolarError,
} from '../lib/polar'
import { verifyWebhook } from '../lib/webhook'
import { internal } from './_generated/api'
import { type ActionCtx, httpAction, internalAction } from './_generated/server'

const event = z.object({ type: z.string() })

const subscriptionEvent = z.object({
    data: z.object({
        customer: z.object({ external_id: z.string().nullish() }),
        product: z.object({ metadata: z.record(z.string(), z.unknown()) }),
    }),
})

function parsedBody(body: string): unknown {
    try {
        return JSON.parse(body)
    } catch {
        return null
    }
}

function accountToSync(body: unknown): string | null {
    if (!event.safeParse(body).data?.type.startsWith('subscription.')) {
        return null
    }
    const parsed = subscriptionEvent.safeParse(body)
    if (!parsed.success) {
        logBillingFailure(
            new Error('Polar sent a subscription event Nemu can’t read')
        )
        return null
    }
    const { customer, product } = parsed.data.data
    return isNemuProduct(product) ? (customer.external_id ?? null) : null
}

export const polarWebhookHttp = httpAction(async (ctx, req) => {
    const secret = process.env.POLAR_WEBHOOK_SECRET
    if (!secret) return jsonError(503, 'not_configured')
    const body = await req.text()
    if (!(await verifyWebhook('webhook', secret, req.headers, body))) {
        return jsonError(401, 'bad_signature')
    }
    const accountId = accountToSync(parsedBody(body))
    if (accountId === null) return json(200, { ok: true })
    try {
        await syncAccount(ctx, accountId)
    } catch (error) {
        logBillingFailure(error)
        if (!(error instanceof MisconfiguredProduct)) {
            return jsonError(500, 'internal')
        }
    }
    return json(200, { ok: true })
})

const MAX_WAITS = 5

async function waitingForRateLimit<T>(work: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits += 1) {
        try {
            return await work()
        } catch (error) {
            const wait = error instanceof PolarError ? error.retryAfterMs : null
            if (wait === null || waits === MAX_WAITS) throw error
            await new Promise((resolve) => setTimeout(resolve, wait))
        }
    }
}

async function subscribedAccounts(): Promise<string[]> {
    return await accountsSubscribedTo(await nemuProducts())
}

type Reconciled = {
    checked: number
    changed: Array<{ accountId: string; before: Plan; after: Plan }>
    failed: Array<{ accountId: string; error: string }>
    unknownToPolar: string[]
}

async function reconcileAll(ctx: ActionCtx): Promise<Reconciled> {
    const subscribed = await waitingForRateLimit(subscribedAccounts)
    const stored: Array<{
        accountId: string
        paid: boolean
        subscribed: boolean
    }> = await ctx.runQuery(internal.plans.accountsWithPlans, {})
    const unforgotten: string[] = await ctx.runQuery(
        internal.clerk.accountsToForget,
        {}
    )
    const accounts = new Set([
        ...subscribed,
        ...unforgotten,
        ...stored.filter((row) => row.subscribed).map((row) => row.accountId),
    ])
    const result: Reconciled = {
        checked: accounts.size,
        changed: [],
        failed: [],
        unknownToPolar: stored
            .filter((row) => row.paid && !accounts.has(row.accountId))
            .map((row) => row.accountId),
    }
    for (const accountId of accounts) {
        try {
            const before: Plan = await ctx.runQuery(internal.plans.storedPlan, {
                accountId,
            })
            await waitingForRateLimit(() => syncAccount(ctx, accountId))
            const after: Plan = await ctx.runQuery(internal.plans.storedPlan, {
                accountId,
            })
            if (before !== after) {
                result.changed.push({ accountId, before, after })
            }
        } catch (error) {
            result.failed.push({
                accountId,
                error: error instanceof Error ? error.message : 'unknown',
            })
        }
    }
    return result
}

export const reconcile = internalAction({
    args: {},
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
        unknownToPolar: v.array(v.string()),
    }),
    handler: async (ctx): Promise<Reconciled> => await reconcileAll(ctx),
})

export const reconcileDaily = internalAction({
    args: {},
    returns: v.null(),
    handler: async (ctx) => {
        if (!hasPolar()) return null
        const { failed } = await reconcileAll(ctx)
        if (failed.length > 0) {
            logBillingFailure(
                new Error(
                    `Couldn’t check ${failed.length} Accounts with Polar: ${failed[0]?.error}`
                )
            )
        }
        return null
    },
})
