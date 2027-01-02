import type { BillingInterval } from '@nemu/controller/plans'
import { PLAN_CATALOG, PLAN_CURRENCY, type Plan } from '@nemu/protocol/plans'

const PER: Record<BillingInterval, string> = {
    month: 'a month',
    annual: 'a year',
}

export const perInterval = (price: string, interval: BillingInterval) =>
    `${price} ${PER[interval]}`

export function catalogPrice(plan: Plan, interval: BillingInterval): string {
    const { monthlyCents, annualCents } = PLAN_CATALOG[plan]
    const cents = interval === 'annual' ? annualCents : monthlyCents
    const price = new Intl.NumberFormat('en-US', {
        currency: PLAN_CURRENCY,
        minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
        style: 'currency',
    }).format(cents / 100)
    return perInterval(price, interval)
}
