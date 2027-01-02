import {
    changesNow,
    PLAN_CURRENCY,
    type PlanChoice,
} from '@nemu/protocol/plans'
import { v } from 'convex/values'
import { literals } from 'convex-helpers/validators'
import {
    ensureCustomer,
    logBillingFailure,
    type NemuSubscription,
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

async function orUnavailable<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work()
    } catch (error) {
        if (errorCode(error) !== null) throw error
        logBillingFailure(error)
        throw codedError('billing_unavailable')
    }
}

async function change(
    { subscription }: NemuSubscription,
    update: SubscriptionUpdate
): Promise<PolarSubscription> {
    try {
        return await updateSubscription(subscription.id, update)
    } catch (error) {
        if (error instanceof PolarError && error.status === 402) {
            throw codedError('payment_failed')
        }
        throw error
    }
}

function requirePaid(
    current: NemuSubscription | undefined
): asserts current is NemuSubscription {
    if (!current) throw codedError('no_subscription')
}

async function changeTo(
    current: NemuSubscription,
    choice: PlanChoice
): Promise<PolarSubscription | null> {
    const { status, cancel_at_period_end, pending_update } =
        current.subscription
    if (status === 'past_due') throw codedError('payment_due')
    if (cancel_at_period_end) throw codedError('plan_ending')
    if (sameChoice(current.choice, choice)) {
        return pending_update
            ? await change(current, { pending_update: null })
            : null
    }
    const product = await productFor(choice)
    if (pending_update?.product_id === product.id) return null
    return await change(current, {
        product_id: product.id,
        proration_behavior: changesNow(current.choice, choice)
            ? 'invoice'
            : 'next_period',
    })
}

export const checkout = authedAction({
    args: { ...offer, returnTo: v.string() },
    returns: page,
    handler: async (ctx, { returnTo, ...choice }): Promise<{ url: string }> =>
        await orUnavailable(async () => {
            if (!rollout().billing) throw codedError('billing_off')
            const accountId = ctx.identity.subject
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
            const url = await createCheckout({
                productId: product.id,
                customerId: await ensureCustomer(accountId),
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
        await orUnavailable(async () => {
            const back = returnPage(returnTo)
            const customer = await customerOf(ctx.identity.subject)
            if (!customer) throw codedError('no_subscription')
            return { url: await createPortalSession(customer.id, back.href) }
        }),
})

export const changePlan = authedAction({
    args: offer,
    returns: v.null(),
    handler: async (ctx, choice): Promise<null> =>
        await orUnavailable(async () => {
            if (!rollout().billing) throw codedError('billing_off')
            const accountId = ctx.identity.subject
            const [current] = await syncAccount(ctx, accountId)
            requirePaid(current)
            const changed = await changeTo(current, choice)
            if (changed) await syncAccount(ctx, accountId, [changed])
            return null
        }),
})

export const cancel = authedAction({
    args: {},
    returns: v.null(),
    handler: async (ctx): Promise<null> =>
        await orUnavailable(async () => {
            const accountId = ctx.identity.subject
            const paid = await syncAccount(ctx, accountId)
            requirePaid(paid[0])
            const changed: PolarSubscription[] = []
            for (const one of paid) {
                const { id, status, cancel_at_period_end } = one.subscription
                if (status === 'past_due') {
                    changed.push(await revokeSubscription(id))
                } else if (!cancel_at_period_end) {
                    changed.push(
                        await change(one, { cancel_at_period_end: true })
                    )
                }
            }
            if (changed.length > 0) await syncAccount(ctx, accountId, changed)
            return null
        }),
})

export const keep = authedAction({
    args: {},
    returns: v.null(),
    handler: async (ctx): Promise<null> =>
        await orUnavailable(async () => {
            const accountId = ctx.identity.subject
            const [current] = await syncAccount(ctx, accountId)
            requirePaid(current)
            let { subscription } = current
            if (subscription.cancel_at_period_end) {
                subscription = await change(current, {
                    cancel_at_period_end: false,
                })
            }
            if (subscription.pending_update) {
                subscription = await change(current, { pending_update: null })
            }
            if (subscription !== current.subscription) {
                await syncAccount(ctx, accountId, [subscription])
            }
            return null
        }),
})

export const refresh = authedAction({
    args: {},
    returns: v.null(),
    handler: async (ctx): Promise<null> =>
        await orUnavailable(async () => {
            await syncAccount(ctx, ctx.identity.subject)
            return null
        }),
})
