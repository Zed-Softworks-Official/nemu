import { PLAN_CATALOG, type Plan } from '@nemu/protocol/plans'
import type { HomePlan, PlanOverview, PlanSubscription } from './plans.ts'

const LAKE = 'lake'

const MONTHLY: PlanSubscription = {
    interval: 'month',
    status: 'active',
    periodEnd: Date.UTC(2030, 0, 15, 12),
    ending: false,
    next: null,
}

export function fakePlanOverview(
    plan: Plan,
    changes: Partial<Omit<PlanOverview, 'subscription'>> & {
        names?: string[]
        subscription?: Partial<PlanSubscription> | null
    } = {}
): PlanOverview {
    const {
        names = ['Lake House'],
        subscription = plan === 'community' ? null : {},
        ...rest
    } = changes
    const { homes: limit, accountBytes } = PLAN_CATALOG[plan]
    return {
        plan,
        billingEnabled: true,
        trialsEnabled: true,
        homeLimit: limit,
        subscription: subscription && { ...MONTHLY, ...subscription },
        usedBytes: plan === 'community' ? 0 : 240_000_000,
        allowedBytes: accountBytes,
        homes: names.map((name, index) => ({
            controllerId: index === 0 ? LAKE : `home-${index}`,
            name,
            covered: index < limit,
            chosen: false,
        })),
        ...rest,
    }
}

export function fakeHomePlan(
    plan: Plan,
    source: HomePlan['source'],
    changes: Partial<HomePlan> = {}
): HomePlan {
    const { backupsPerHome, homeBytes } = PLAN_CATALOG[plan]
    return {
        role: 'owner',
        plan,
        source,
        paidByYou: source === 'plan',
        relayAllowed: source !== null,
        trial: { state: 'available', endsAt: null },
        backup: {
            retention: backupsPerHome,
            usedBytes: source === null ? 0 : 240_000_000,
            allowedBytes: homeBytes,
        },
        ...changes,
    }
}
