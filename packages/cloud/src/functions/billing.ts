import {
    changesNow,
    PLAN_CURRENCY,
    type PlanChoice,
} from '@nemu/protocol/plans'
import { v } from 'convex/values'
import { literals } from 'convex-helpers/validators'
import {
    bestFirst,
    billingRateLimiter,
    changeSubscriptions,
    ensureCustomer,
    isDeletedAccount,
    logBillingFailure,
    productFor,
    sameChoice,
    syncAccount,
} from '../lib/billing'
import { authedAction } from '../lib/customFunctions'
import { codedError, errorCode } from '../lib/errors'
import { choiceValidator } from '../lib/plans'
import {
    createCheckout,
    createPortalSession,
    customerOf,
    PolarError,
    type PolarSubscription,
    revokeSubscription,
    type SubscriptionUpdate,
    updateSubscription,
} from '../lib/polar'
import { rollout } from '../lib/rollout'
import type { ActionCtx } from './_generated/server'

const offer = {
    plan: literals('supporter', 'whale'),
    interval: choiceValidator.fields.interval,
}

const page = v.object({ url: v.string() })

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

function returnPage(returnTo: string): URL {
    const url = new URL(returnTo)
    const allowed =
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname))
    if (!allowed || url.username || url.password) {
        throw new Error('returnTo is not an https URL')
    }
    return url
}

async function billingCall<T>(
    ctx: ActionCtx & { identity: { subject: string } },
    work: (accountId: string) => Promise<T>
): Promise<T> {
    const accountId = ctx.identity.subject
    try {
        const { ok } = await billingRateLimiter.limit(
            ctx,
            'billingPerAccount',
            { key: accountId }
        )
        if (!ok) throw codedError('billing_busy')
        return await work(accountId)
    } catch (error) {
        if (errorCode(error) !== null) throw error
        logBillingFailure(error)
        throw codedError('billing_unavailable')
    }
}

async function change(
    { id }: PolarSubscription,
    update: SubscriptionUpdate
): Promise<PolarSubscription> {
    try {
        return await updateSubscription(id, update)
    } catch (error) {
        if (error instanceof PolarError && error.status === 402) {
            throw codedError('payment_failed')
        }
        throw error
    }
}

async function changeTo(
    live: PolarSubscription[],
    choice: PlanChoice,
    shownAsNow: boolean
): Promise<PolarSubscription | null> {
    const [current] = bestFirst(live)
    if (!current) throw codedError('no_subscription')
    const { subscription } = current
    const { status, cancel_at_period_end, pending_update } = subscription
    if (status === 'past_due') throw codedError('payment_due')
    if (cancel_at_period_end) throw codedError('plan_ending')
    if (sameChoice(current.choice, choice)) {
        return pending_update
            ? await change(subscription, { pending_update: null })
            : null
    }
    const product = await productFor(choice)
    if (pending_update?.product_id === product.id) return null
    const now = changesNow(current.choice, choice)
    if (now !== shownAsNow) throw codedError('plan_changed')
    return await change(subscription, {
        product_id: product.id,
        proration_behavior: now ? 'invoice' : 'next_period',
    })
}

export const checkout = authedAction({
    args: { ...offer, returnTo: v.string() },
    returns: page,
    handler: async (ctx, { returnTo, ...choice }): Promise<{ url: string }> =>
        await billingCall(ctx, async (accountId) => {
            if (!rollout().billing) throw codedError('billing_off')
            const back = returnPage(returnTo)
            const done = new URL(back)
            done.searchParams.set('checkout', 'done')
            const [current] = await syncAccount(ctx, accountId)
            if (current) {
                throw codedError(
                    current.subscription.status === 'past_due'
                        ? 'payment_due'
                        : 'already_subscribed'
                )
            }
            const product = await productFor(choice)
            const customerId = await ensureCustomer(accountId)
            if (await isDeletedAccount(ctx, accountId)) {
                await syncAccount(ctx, accountId)
                throw new Error('A deleted Account tried to buy a Plan')
            }
            const url = await createCheckout({
                productId: product.id,
                customerId,
                currency: PLAN_CURRENCY,
                successUrl: done.href,
                returnUrl: back.href,
            })
            return { url }
        }),
})

export const portal = authedAction({
    args: { returnTo: v.string() },
    returns: page,
    handler: async (ctx, { returnTo }): Promise<{ url: string }> =>
        await billingCall(ctx, async (accountId) => {
            const back = returnPage(returnTo)
            const customer = await customerOf(accountId)
            if (!customer) throw codedError('no_subscription')
            return { url: await createPortalSession(customer.id, back.href) }
        }),
})

export const changePlan = authedAction({
    args: { ...offer, now: v.boolean() },
    returns: v.null(),
    handler: async (ctx, { now, ...choice }): Promise<null> =>
        await billingCall(ctx, async (accountId) => {
            if (!rollout().billing) throw codedError('billing_off')
            await changeSubscriptions(ctx, accountId, async (live, made) => {
                const changed = await changeTo(live, choice, now)
                if (changed) made(changed)
            })
            return null
        }),
})

export const cancel = authedAction({
    args: {},
    returns: v.null(),
    handler: async (ctx): Promise<null> =>
        await billingCall(ctx, async (accountId) => {
            await changeSubscriptions(ctx, accountId, async (live, made) => {
                if (live.length === 0) throw codedError('no_subscription')
                for (const one of live) {
                    if (one.status === 'past_due') {
                        made(await revokeSubscription(one.id))
                    } else if (!one.cancel_at_period_end) {
                        made(await change(one, { cancel_at_period_end: true }))
                    }
                }
            })
            return null
        }),
})

export const keep = authedAction({
    args: {},
    returns: v.null(),
    handler: async (ctx): Promise<null> =>
        await billingCall(ctx, async (accountId) => {
            await changeSubscriptions(ctx, accountId, async (live, made) => {
                const [current] = bestFirst(live)
                if (!current) throw codedError('no_subscription')
                const { subscription } = current
                if (subscription.cancel_at_period_end) {
                    made(
                        await change(subscription, {
                            cancel_at_period_end: false,
                        })
                    )
                }
                if (subscription.pending_update) {
                    made(await change(subscription, { pending_update: null }))
                }
            })
            return null
        }),
})

export const refresh = authedAction({
    args: {},
    returns: v.null(),
    handler: async (ctx): Promise<null> =>
        await billingCall(ctx, async (accountId) => {
            await syncAccount(ctx, accountId)
            return null
        }),
})
