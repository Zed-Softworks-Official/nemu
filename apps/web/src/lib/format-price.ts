import { PLAN_CURRENCY } from '@nemu/protocol/plans'

export function formatPrice(cents: number) {
    return new Intl.NumberFormat('en-US', {
        currency: PLAN_CURRENCY,
        minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
        style: 'currency',
    }).format(cents / 100)
}
