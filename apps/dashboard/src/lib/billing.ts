import { useClerk, useUser } from '@clerk/nextjs'
import { usePlans, useSubscription } from '@clerk/nextjs/experimental'
import { planForSlug } from '@nemu/cloud'
import type {
    BillingInterval,
    PlanOverview,
    PlanRenewal,
} from '@nemu/controller/plans'
import type { Plan } from '@nemu/protocol/plans'

type Subscription = NonNullable<ReturnType<typeof useSubscription>['data']>
type Item = Subscription['subscriptionItems'][number]
type Money = { amountFormatted: string; currencySymbol: string }

export type PricePreview = {
    price: string
    dueNow: string | null
    startsAt: number | null
}

export type Billing = {
    state: 'loading' | 'unavailable' | 'ready'
    refreshing: boolean
    planIds: Partial<Record<Plan, string>>
    current: {
        plan: Plan
        interval: BillingInterval
        pastDue: boolean
        ending: boolean
        periodEnd: number | null
    } | null
    next: PlanRenewal['next']
    preview: (plan: Plan, interval: BillingInterval) => Promise<PricePreview>
    cancel: (() => Promise<void>) | null
    reload: () => Promise<void>
}

const money = ({ currencySymbol, amountFormatted }: Money): string =>
    `${currencySymbol}${amountFormatted}`

const paidPlan = (item: Item): Plan | null => {
    const plan = planForSlug(item.plan.slug)
    return plan === 'community' ? null : plan
}

export function useBilling(): Billing {
    const { billing } = useClerk()
    const { isLoaded } = useUser()
    const subscription = useSubscription({
        for: 'user',
        keepPreviousData: true,
    })
    const offers = usePlans({ for: 'user', keepPreviousData: true })

    const planIds: Billing['planIds'] = {}
    for (const offer of offers.data ?? []) {
        const plan = planForSlug(offer.slug)
        if (plan) planIds[plan] = offer.id
    }

    const items = subscription.data?.subscriptionItems ?? []
    const paidItem = (status: Item['status']) =>
        items.find((item) => item.status === status && paidPlan(item) !== null)
    const currentItem = paidItem('active') ?? paidItem('past_due')
    const nextItem = paidItem('upcoming')
    const currentPlan = currentItem && paidPlan(currentItem)
    const nextPlan = nextItem && paidPlan(nextItem)
    const cancelable =
        nextItem ?? (currentItem?.canceledAt ? undefined : currentItem)

    async function reload() {
        await Promise.all([subscription.revalidate(), offers.revalidate()])
    }

    const loaded =
        subscription.data !== undefined && Object.keys(planIds).length > 0
    const loading = !isLoaded || subscription.isLoading || offers.isLoading

    return {
        state: loaded ? 'ready' : loading ? 'loading' : 'unavailable',
        refreshing: subscription.isFetching,
        planIds,
        current:
            currentItem && currentPlan
                ? {
                      plan: currentPlan,
                      interval: currentItem.planPeriod,
                      pastDue: currentItem.status === 'past_due',
                      ending: currentItem.canceledAt !== null,
                      periodEnd: currentItem.periodEnd?.getTime() ?? null,
                  }
                : null,
        next:
            nextItem && nextPlan
                ? {
                      plan: nextPlan,
                      interval: nextItem.planPeriod,
                      startsAt: nextItem.periodStart.getTime(),
                  }
                : null,
        async preview(plan, interval) {
            const planId = planIds[plan]
            if (!planId) throw new Error('Clerk does not offer this Plan')
            const { totals, isImmediatePlanChange, planPeriodStart } =
                await billing.startCheckout({ planId, planPeriod: interval })
            if (!isImmediatePlanChange && planPeriodStart === undefined) {
                throw new Error('Clerk did not say when this Plan starts')
            }
            return {
                price: money(
                    totals.totalsDuePerPeriod?.grandTotal ??
                        totals.totalDuePerPeriod ??
                        totals.grandTotal
                ),
                dueNow:
                    isImmediatePlanChange && totals.totalDueNow
                        ? money(totals.totalDueNow)
                        : null,
                startsAt: isImmediatePlanChange
                    ? null
                    : (planPeriodStart ?? null),
            }
        },
        cancel: cancelable
            ? async () => {
                  await cancelable.cancel({})
                  await reload()
              }
            : null,
        reload,
    }
}

export function renewalOf(
    overview: PlanOverview,
    billing: Pick<Billing, 'state' | 'current' | 'next'>
): PlanRenewal {
    const own = billing.current?.plan === overview.plan ? billing.current : null
    const { subscription } = overview
    const endsAt =
        subscription?.periodEnd ?? (own?.ending ? own.periodEnd : null)
    return {
        interval: own?.interval ?? subscription?.interval ?? null,
        renewsAt:
            endsAt !== null
                ? null
                : (own?.periodEnd ??
                  (billing.state === 'loading'
                      ? 'loading'
                      : billing.state === 'unavailable' || subscription
                        ? 'unknown'
                        : null)),
        endsAt,
        next: own ? billing.next : null,
    }
}
