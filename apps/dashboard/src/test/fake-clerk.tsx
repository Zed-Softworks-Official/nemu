import type { BillingInterval } from '@nemu/controller/plans'
import { PLAN_CATALOG, type Plan } from '@nemu/protocol/plans'
import {
    type Attributes,
    cloneElement,
    type MouseEvent,
    type ReactElement,
    useSyncExternalStore,
} from 'react'

type Item = {
    id: string
    plan: { id: string; slug: string }
    planPeriod: BillingInterval
    status: 'active' | 'past_due' | 'upcoming' | 'ended'
    periodStart: Date
    periodEnd: Date | null
    canceledAt: Date | null
    cancel: () => Promise<void>
}

type Checkout = {
    planId: string
    planPeriod: BillingInterval
    onSubscriptionComplete: () => void
    checkoutProps: { onClose?: () => void }
}

type Loaded = {
    data: { subscriptionItems: Item[] } | null | undefined
    isLoading: boolean
    isFetching: boolean
}

const OFFERS = (['community', 'supporter', 'whale'] as const).map((slug) => ({
    id: `cplan_${slug}`,
    slug: slug === 'community' ? 'free_user' : slug,
}))

const READY: Loaded = {
    data: { subscriptionItems: [] },
    isLoading: false,
    isFetching: false,
}

const money = (cents: number) => ({
    amount: cents,
    amountFormatted: (cents / 100).toFixed(2),
    currency: 'USD',
    currencySymbol: '$',
})

class FakeClerk {
    subscription: Loaded = READY
    offers = OFFERS
    checkout: Checkout | null = null
    canceled: string[] = []
    revalidations = 0
    priceFails = false
    startsAt: number | null = null
    dueNowCents = 0
    private readonly listeners = new Set<() => void>()

    readonly subscribe = (listener: () => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    private set(subscription: Loaded) {
        this.subscription = subscription
        for (const listener of this.listeners) listener()
    }

    reset() {
        this.offers = OFFERS
        this.checkout = null
        this.canceled = []
        this.revalidations = 0
        this.priceFails = false
        this.startsAt = null
        this.dueNowCents = 0
        this.set(READY)
    }

    load() {
        this.offers = []
        this.set({ data: undefined, isLoading: true, isFetching: true })
    }

    fail() {
        this.offers = []
        this.set({ data: undefined, isLoading: false, isFetching: false })
    }

    has(
        ...items: Array<{
            plan: Plan
            interval?: BillingInterval
            status?: Item['status']
            periodEnd?: number
            periodStart?: number
            canceled?: boolean
        }>
    ) {
        this.set({
            ...READY,
            data: {
                subscriptionItems: items.map((item, index) => {
                    const id = `item_${index}_${item.plan}`
                    return {
                        id,
                        plan: { id: `cplan_${item.plan}`, slug: item.plan },
                        planPeriod: item.interval ?? 'month',
                        status: item.status ?? 'active',
                        periodStart: new Date(item.periodStart ?? 0),
                        periodEnd: item.periodEnd
                            ? new Date(item.periodEnd)
                            : null,
                        canceledAt: item.canceled ? new Date(1) : null,
                        cancel: async () => {
                            this.canceled.push(id)
                        },
                    }
                }),
            },
        })
    }

    async startCheckout(options: { planId: string; planPeriod: string }) {
        if (this.priceFails) throw new Error('Clerk is unreachable')
        const offer = PLAN_CATALOG[options.planId.replace('cplan_', '') as Plan]
        const price = money(
            options.planPeriod === 'annual'
                ? offer.annualCents
                : offer.monthlyCents
        )
        return {
            isImmediatePlanChange: this.startsAt === null,
            planPeriodStart: this.startsAt ?? undefined,
            totals: {
                grandTotal: price,
                totalDuePerPeriod: price,
                totalDueNow: money(this.dueNowCents),
            },
        }
    }
}

export const fakeClerk = new FakeClerk()

const clerk = {
    billing: {
        startCheckout: (options: { planId: string; planPeriod: string }) =>
            fakeClerk.startCheckout(options),
    },
    signOut: async () => {},
}

export const useClerk = () => clerk

export const useUser = () => ({
    isLoaded: true,
    user: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        fullName: 'Ada Lovelace',
        imageUrl: '',
    },
})

export const useAuth = () => ({
    isLoaded: true,
    isSignedIn: true,
    getToken,
    sessionId: 'session',
    orgId: null,
    orgRole: null,
    sessionClaims: null,
})

const getToken = async () => 'token'

const revalidate = async () => {
    fakeClerk.revalidations += 1
}

export function useSubscription() {
    const subscription = useSyncExternalStore(
        fakeClerk.subscribe,
        () => fakeClerk.subscription
    )
    return { ...subscription, revalidate }
}

export function usePlans() {
    const offers = useSyncExternalStore(
        fakeClerk.subscribe,
        () => fakeClerk.offers
    )
    return {
        data: offers,
        isLoading: fakeClerk.subscription.isLoading,
        revalidate,
    }
}

type Clickable = Attributes & {
    onClick?: (event: MouseEvent<HTMLElement>) => unknown
}

export function CheckoutButton({
    children,
    ...checkout
}: Checkout & { children: ReactElement<Clickable> }) {
    return cloneElement(children, {
        onClick: async (event: MouseEvent<HTMLElement>) => {
            await children.props.onClick?.(event)
            fakeClerk.checkout = checkout
        },
    })
}
