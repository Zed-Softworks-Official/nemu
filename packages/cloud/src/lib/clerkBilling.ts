import { planForSlug } from './clerkPlans'
import {
    type AccountSubscription,
    type NextPlan,
    type Plan,
    planRank,
} from './plans'
import { isCount, isRecord } from './values'

export type PlanStanding = {
    plan: Plan
    endsAt?: number
    next?: NextPlan
    subscription?: AccountSubscription
}

type Item = Record<string, unknown>

function accessUntil(item: Item, now: number): number | null {
    if (item.status === 'active') return Number.POSITIVE_INFINITY
    if (item.status !== 'canceled' && item.status !== 'trialing') return null
    return isCount(item.period_end) && item.period_end > now
        ? item.period_end
        : null
}

const slugOf = (item: Item): string | null =>
    isRecord(item.plan) && typeof item.plan.slug === 'string'
        ? item.plan.slug
        : null

function subscriptionOf(
    item: Item,
    status: AccountSubscription['status']
): AccountSubscription {
    return {
        interval:
            item.plan_period === 'month' || item.plan_period === 'annual'
                ? item.plan_period
                : null,
        status,
        canceledAt: isCount(item.canceled_at) ? item.canceled_at : null,
    }
}

function upcomingPlan(items: unknown[]): NextPlan | undefined {
    for (const item of items) {
        if (!isRecord(item) || item.status !== 'upcoming') continue
        const slug = slugOf(item)
        const plan = slug === null ? null : planForSlug(slug)
        if (plan === null || plan === 'community') continue
        return { plan, subscription: subscriptionOf(item, 'active') }
    }
    return undefined
}

export function planStanding(
    items: unknown[],
    now: number
): PlanStanding | { unknownSlug: string | null } {
    let plan: Plan = 'community'
    let until = Number.POSITIVE_INFINITY
    let subscription: AccountSubscription | undefined
    for (const item of items) {
        if (!isRecord(item)) continue
        const itemUntil = accessUntil(item, now)
        if (itemUntil === null) continue
        const slug = slugOf(item)
        const itemPlan = slug === null ? null : planForSlug(slug)
        if (itemPlan === null) return { unknownSlug: slug }
        const better = planRank(itemPlan) - planRank(plan)
        if (better < 0 || (better === 0 && itemUntil <= until)) continue
        plan = itemPlan
        until = itemUntil
        subscription = subscriptionOf(item, 'active')
    }
    if (plan === 'community') {
        const pastDue = items.find(
            (item): item is Item => isRecord(item) && item.status === 'past_due'
        )
        return pastDue
            ? { plan, subscription: subscriptionOf(pastDue, 'past_due') }
            : { plan }
    }
    return {
        plan,
        ...(Number.isFinite(until)
            ? { endsAt: until, next: upcomingPlan(items) }
            : {}),
        subscription,
    }
}
