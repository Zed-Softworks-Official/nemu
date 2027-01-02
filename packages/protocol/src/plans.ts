export const PLANS = ['community', 'supporter', 'whale'] as const

export type Plan = (typeof PLANS)[number]

export type PlanOffer = {
    name: string
    monthlyCents: number
    annualCents: number
    homes: number
    backupsPerHome: number
    accountBytes: number
    homeBytes: number
}

const GB = 1_000_000_000

export const PLAN_CATALOG: Readonly<Record<Plan, Readonly<PlanOffer>>> = {
    community: {
        name: 'Community',
        monthlyCents: 0,
        annualCents: 0,
        homes: 0,
        backupsPerHome: 0,
        accountBytes: 0,
        homeBytes: 0,
    },
    supporter: {
        name: 'Cloud',
        monthlyCents: 650,
        annualCents: 6_600,
        homes: 1,
        backupsPerHome: 7,
        accountBytes: GB,
        homeBytes: GB,
    },
    whale: {
        name: 'Cloud+',
        monthlyCents: 1_200,
        annualCents: 12_000,
        homes: 3,
        backupsPerHome: 30,
        accountBytes: 9 * GB,
        homeBytes: 3 * GB,
    },
}

export const PLAN_CURRENCY = 'usd'

export const TRIAL_PLAN: Plan = 'supporter'
export const TRIAL_DAYS = 30

export const BACKUP_GRACE_DAYS = 30

export const MIN_BACKUPS_KEPT = 2

export const BILLING_INTERVALS = ['month', 'annual'] as const

export type BillingInterval = (typeof BILLING_INTERVALS)[number]

export type PlanChoice = { plan: Plan; interval: BillingInterval }

export function changesNow(from: PlanChoice, to: PlanChoice): boolean {
    if (from.plan !== to.plan) {
        return PLANS.indexOf(to.plan) > PLANS.indexOf(from.plan)
    }
    return from.interval === 'month' && to.interval === 'annual'
}
