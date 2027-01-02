import { PLAN_CATALOG, type Plan } from '@nemu/protocol/plans'
import type { HomePlan, PlanOverview } from './plans.ts'

const LAKE = 'lake'

export function fakePlanOverview(
    plan: Plan,
    changes: Partial<PlanOverview> & { names?: string[] } = {}
): PlanOverview {
    const { names = ['Lake House'], ...rest } = changes
    const { homes: limit, accountBytes } = PLAN_CATALOG[plan]
    return {
        plan,
        billingEnabled: true,
        trialsEnabled: true,
        homeLimit: limit,
        subscription:
            plan === 'community'
                ? null
                : {
                      interval: 'month',
                      status: 'active',
                      periodEnd: null,
                      canceledAt: null,
                  },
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
