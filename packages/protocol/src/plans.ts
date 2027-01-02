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
        name: 'Nemu Cloud',
        monthlyCents: 650,
        annualCents: 6_500,
        homes: 1,
        backupsPerHome: 7,
        accountBytes: GB,
        homeBytes: GB,
    },
    whale: {
        name: 'Nemu Cloud Plus',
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
