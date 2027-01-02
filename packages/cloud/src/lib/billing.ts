import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter'
import {
    type BillingInterval,
    PLAN_CATALOG,
    PLAN_CURRENCY,
    type PlanChoice,
} from '@nemu/protocol/plans'
import { components, internal } from '../functions/_generated/api'
import type { ActionCtx } from '../functions/_generated/server'
import { verifiedPrimaryEmail } from './clerkApi'
import { codedError } from './errors'
import { type PlanStanding, planRank } from './plans'
import {
    createCustomer,
    customerOf,
    customerWithEmail,
    deleteCustomerOf,
    getProduct,
    isCreatedByNemu,
    isLive,
    isNemuProduct,
    linkCustomer,
    liveSubscriptionsOf,
    nemuProducts,
    PolarError,
    type PolarProduct,
    type PolarSubscription,
    planNamedBy,
    revokeSubscription,
} from './polar'

export const billingRateLimiter = new RateLimiter(components.rateLimiter, {
    billingPerAccount: {
        kind: 'token bucket',
        rate: 20,
        period: MINUTE,
        capacity: 20,
    },
})

const INTERVALS: Readonly<Record<string, BillingInterval>> = {
    month: 'month',
    year: 'annual',
}

export class MisconfiguredProduct extends Error {}

export type NemuSubscription = {
    subscription: PolarSubscription
    choice: PlanChoice
}

function planChoiceOf(product: PolarProduct): PlanChoice {
    const plan = planNamedBy(product)
    const interval =
        product.recurring_interval_count === 1
            ? INTERVALS[product.recurring_interval ?? '']
            : undefined
    if ((plan !== 'supporter' && plan !== 'whale') || !interval) {
        throw new MisconfiguredProduct(
            `Polar product ${product.id} names no Plan Nemu sells`
        )
    }
    return { plan, interval }
}

export const sameChoice = (a: PlanChoice, b: PlanChoice): boolean =>
    a.plan === b.plan && a.interval === b.interval

function isSoldAs(product: PolarProduct, choice: PlanChoice): boolean {
    if (product.is_archived || product.visibility === 'draft') return false
    try {
        return sameChoice(planChoiceOf(product), choice)
    } catch (error) {
        logBillingFailure(error)
        return false
    }
}

function hasCatalogPrice(
    { prices }: PolarProduct,
    { plan, interval }: PlanChoice
): boolean {
    const { monthlyCents, annualCents } = PLAN_CATALOG[plan]
    const current = prices.filter((price) => !price.is_archived)
    const charged = current.filter(
        (price) => price.price_currency === PLAN_CURRENCY
    )
    return (
        current.every((price) => price.amount_type === 'fixed') &&
        charged.length === 1 &&
        charged[0]?.price_amount ===
            (interval === 'month' ? monthlyCents : annualCents)
    )
}

export async function productFor(choice: PlanChoice): Promise<PolarProduct> {
    const [product, ...others] = (await nemuProducts()).filter((one) =>
        isSoldAs(one, choice)
    )
    const name = `${choice.plan} by ${choice.interval}`
    if (!product) {
        throw new MisconfiguredProduct(`No Polar product sells ${name}`)
    }
    if (others.length > 0) {
        throw new MisconfiguredProduct(
            `${others.length + 1} Polar products sell ${name}`
        )
    }
    if (!hasCatalogPrice(product, choice)) {
        throw new MisconfiguredProduct(
            `Polar product ${product.id} doesn’t charge the catalog price of ${name}`
        )
    }
    return product
}

const isPastDue = ({ subscription }: NemuSubscription): boolean =>
    subscription.status === 'past_due'

function betterFirst(a: NemuSubscription, b: NemuSubscription): number {
    return (
        Number(isPastDue(a)) - Number(isPastDue(b)) ||
        planRank(b.choice.plan) - planRank(a.choice.plan) ||
        Number(a.subscription.cancel_at_period_end) -
            Number(b.subscription.cancel_at_period_end) ||
        b.subscription.current_period_end - a.subscription.current_period_end
    )
}

async function scheduledChange({
    subscription,
}: NemuSubscription): Promise<Pick<PlanStanding, 'endsAt' | 'next'>> {
    const pending = subscription.pending_update
    if (!pending?.product_id) return {}
    const product = await getProduct(pending.product_id)
    return {
        endsAt: pending.applies_at,
        ...(isNemuProduct(product) ? { next: planChoiceOf(product) } : {}),
    }
}

async function planStanding(
    current: NemuSubscription | null
): Promise<PlanStanding> {
    if (!current) return { plan: 'community' }
    const { subscription, choice } = current
    const details = {
        interval: choice.interval,
        periodEnd: subscription.current_period_end,
    }
    const cancellation = subscription.cancel_at_period_end
        ? { endsAt: subscription.ends_at ?? subscription.current_period_end }
        : null
    if (isPastDue(current)) {
        return {
            plan: 'community',
            ...cancellation,
            subscription: { ...details, status: 'past_due' },
        }
    }
    return {
        plan: choice.plan,
        ...(cancellation ?? (await scheduledChange(current))),
        subscription: { ...details, status: 'active' },
    }
}

function withLatest(
    listed: PolarSubscription[],
    changed: PolarSubscription[]
): PolarSubscription[] {
    const latest = new Map([...listed, ...changed].map((one) => [one.id, one]))
    return [...latest.values()].filter(isLive)
}

export const bestFirst = (live: PolarSubscription[]): NemuSubscription[] =>
    live
        .map((subscription) => ({
            subscription,
            choice: planChoiceOf(subscription.product),
        }))
        .sort(betterFirst)

async function storeStanding(
    ctx: ActionCtx,
    accountId: string,
    eventAt: number,
    live: PolarSubscription[]
): Promise<NemuSubscription[]> {
    const ours = bestFirst(live)
    if (ours.length > 1) {
        logBillingFailure(
            new Error(
                `One customer pays for ${ours.length} Nemu subscriptions: ${ours.map(({ subscription }) => subscription.id).join(', ')}`
            )
        )
    }
    await ctx.runMutation(internal.plans.setPlanFromPolar, {
        accountId,
        eventAt,
        ...(await planStanding(ours[0] ?? null)),
    })
    return ours
}

export const isDeletedAccount = (
    ctx: ActionCtx,
    accountId: string
): Promise<boolean> => ctx.runQuery(internal.clerk.isDeleted, { accountId })

export async function syncAccount(
    ctx: ActionCtx,
    accountId: string
): Promise<NemuSubscription[]> {
    if (await isDeletedAccount(ctx, accountId)) {
        await forgetCustomer(ctx, accountId)
        return []
    }
    const eventAt = Date.now()
    const { ours } = await liveSubscriptionsOf(accountId)
    return await storeStanding(ctx, accountId, eventAt, ours)
}

export async function changeSubscriptions(
    ctx: ActionCtx,
    accountId: string,
    work: (
        live: PolarSubscription[],
        made: (one: PolarSubscription) => void
    ) => Promise<void>
): Promise<void> {
    let eventAt = Date.now()
    const { ours: live } = await liveSubscriptionsOf(accountId)
    const changed: PolarSubscription[] = []
    try {
        await work(live, (one) => {
            eventAt = Date.now()
            changed.push(one)
        })
    } finally {
        try {
            await storeStanding(
                ctx,
                accountId,
                eventAt,
                withLatest(live, changed)
            )
        } catch (error) {
            logBillingFailure(error)
        }
    }
}

async function claimCustomer(
    accountId: string,
    email: string,
    refusal: PolarError
): Promise<string> {
    const madeMeanwhile = await customerOf(accountId)
    if (madeMeanwhile) return madeMeanwhile.id
    const existing = await customerWithEmail(email)
    if (!existing) {
        throw refusal.refusedFields.includes('body.email')
            ? codedError('billing_email_unusable')
            : refusal
    }
    if (existing.external_id) throw codedError('billing_email_taken')
    return (await linkCustomer(existing.id, accountId)).id
}

export async function ensureCustomer(accountId: string): Promise<string> {
    const known = await customerOf(accountId)
    if (known) return known.id
    const email = await verifiedPrimaryEmail(accountId)
    if (!email) throw codedError('billing_email_unverified')
    try {
        return (await createCustomer(accountId, email)).id
    } catch (error) {
        if (error instanceof PolarError && error.status === 422) {
            return await claimCustomer(accountId, email, error)
        }
        throw error
    }
}

async function eraseFromPolar(accountId: string): Promise<void> {
    const customer = await customerOf(accountId)
    if (!customer) return
    const { ours, paysOthers } = await liveSubscriptionsOf(accountId)
    if (isCreatedByNemu(customer) && !paysOthers) {
        await deleteCustomerOf(accountId)
        return
    }
    for (const { id } of ours) await revokeSubscription(id)
    logBillingFailure(
        new Error(
            `Kept the Polar customer ${customer.id} of a deleted Account: another product may need it`
        )
    )
}

export async function forgetCustomer(
    ctx: ActionCtx,
    accountId: string
): Promise<void> {
    await eraseFromPolar(accountId)
    await ctx.runMutation(internal.clerk.customerForgotten, { accountId })
}

export function logBillingFailure(error: unknown): void {
    // biome-ignore lint/suspicious/noConsole: the only trace of a payment problem the owner has to fix
    console.error(
        'Billing problem',
        error instanceof Error ? error.message : 'unknown'
    )
}
