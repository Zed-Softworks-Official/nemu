import rateLimiter from '@convex-dev/rate-limiter/test'
import { changesNow, type PlanChoice } from '@nemu/protocol/plans'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { errorCode } from '../lib/errors'
import {
    type FakePolar,
    fakePolar,
    nemuProduct,
    otherAppProduct,
    signedRequest,
    WEBHOOK_SECRET,
} from '../lib/testing'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const BUYER = 'user_buyer'
const PAGE = 'https://app.nemu.test/settings?section=plan'
const DAY = 24 * 60 * 60 * 1000
const START = new Date('2027-01-05T12:00:00Z').getTime()

const CLOUD: PlanChoice = { plan: 'supporter', interval: 'month' }
const CLOUD_YEARLY: PlanChoice = { plan: 'supporter', interval: 'annual' }
const PLUS: PlanChoice = { plan: 'whale', interval: 'month' }
const PLUS_YEARLY: PlanChoice = { plan: 'whale', interval: 'annual' }

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

let polar: FakePolar
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.stubEnv('PLANS_BILLING', 'true')
    vi.stubEnv('POLAR_WEBHOOK_SECRET', WEBHOOK_SECRET)
    polar = fakePolar()
    polar.clerkEmails[BUYER] = { email: 'Buyer@example.com', verified: true }
    log = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const as = (t: TestConvex, accountId = BUYER) =>
    t.withIdentity({ subject: accountId, issuer: 'https://clerk.nemu.test' })

const view = async (t: TestConvex) => {
    const { plan, subscription } = await as(t).query(api.plans.overview, {})
    return { plan, subscription }
}

const stored = async (t: TestConvex) =>
    await t.run(async (ctx) => await ctx.db.query('accountPlans').collect())

async function codeOf(work: Promise<unknown>) {
    try {
        return await work
    } catch (error) {
        const code = errorCode(error)
        if (code === null) throw error
        return code
    }
}

const offer = ({ plan, interval }: PlanChoice) => ({
    plan: plan as 'supporter' | 'whale',
    interval,
})

const act = {
    checkout: (t: TestConvex, choice = CLOUD, returnTo = PAGE) =>
        codeOf(
            as(t).action(api.billing.checkout, { ...offer(choice), returnTo })
        ),
    portal: (t: TestConvex) =>
        codeOf(as(t).action(api.billing.portal, { returnTo: PAGE })),
    change: async (t: TestConvex, choice: PlanChoice, now?: boolean) => {
        const product = polar.subscriptions.at(-1)?.product
        const from: PlanChoice = {
            plan:
                product?.metadata.nemu_plan === 'whale' ? 'whale' : 'supporter',
            interval:
                product?.recurring_interval === 'year' ? 'annual' : 'month',
        }
        return await codeOf(
            as(t).action(api.billing.changePlan, {
                ...offer(choice),
                now: now ?? changesNow(from, choice),
            })
        )
    },
    cancel: (t: TestConvex) => codeOf(as(t).action(api.billing.cancel, {})),
    keep: (t: TestConvex) => codeOf(as(t).action(api.billing.keep, {})),
    refresh: (t: TestConvex) => codeOf(as(t).action(api.billing.refresh, {})),
}

const subscriptionEvent = (
    accountId: string | null = BUYER,
    product: { metadata: unknown } = nemuProduct(CLOUD)
) => ({
    type: 'subscription.updated',
    data: { customer: { external_id: accountId }, product },
})

async function deliver(
    t: TestConvex,
    event: unknown = subscriptionEvent(),
    options = {}
) {
    const response = await t.fetch(
        '/polar/webhook',
        await signedRequest('webhook', event, options)
    )
    return response.status
}

describe('Buying a Plan', () => {
    test('opens a checkout that only this Account can pay, at the catalog price', async () => {
        const t = setup()

        expect(await act.checkout(t)).toEqual({
            url: 'https://sandbox.polar.sh/checkout/session',
        })

        expect(polar.calls('POST')).toEqual([
            {
                path: '/v1/customers/',
                body: {
                    email: 'buyer@example.com',
                    external_id: BUYER,
                    metadata: { nemu_created: 'true' },
                },
            },
            {
                path: '/v1/checkouts/',
                body: {
                    products: ['supporter-month'],
                    customer_id: 'customer-1',
                    currency: 'usd',
                    allow_trial: false,
                    allow_discount_codes: false,
                    success_url: `${PAGE}&checkout=done`,
                    return_url: PAGE,
                },
            },
        ])
        expect(await view(t)).toEqual({ plan: 'community', subscription: null })
    })

    test('the paid subscription becomes the Plan, through the webhook or a refresh', async () => {
        for (const tell of [deliver, act.refresh]) {
            const t = setup()
            polar.subscriptions = []
            const { current_period_end } = polar.subscribe(BUYER, PLUS_YEARLY)

            await tell(t)

            expect(await view(t)).toEqual({
                plan: 'whale',
                subscription: {
                    interval: 'annual',
                    status: 'active',
                    periodEnd: current_period_end,
                    ending: false,
                    next: null,
                },
            })
        }
    })

    test('a second checkout reuses the customer', async () => {
        const t = setup()
        await act.checkout(t)
        await act.checkout(t, PLUS)
        expect(polar.customers).toHaveLength(1)
        expect(polar.calls('POST')).toHaveLength(3)
    })

    test('a subscription the webhook never told us about stops a second one', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)

        expect(await act.checkout(t, PLUS)).toBe('already_subscribed')

        expect(polar.calls('POST')).toEqual([])
        expect((await view(t)).plan).toBe('supporter')
    })

    test('an unpaid subscription is paid in the portal, not bought again', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD, { status: 'past_due' })
        expect(await act.checkout(t)).toBe('payment_due')
    })

    test('is refused while the switch is off, without asking Polar', async () => {
        const t = setup()
        vi.stubEnv('PLANS_BILLING', '')
        expect(await act.checkout(t)).toBe('billing_off')
        expect(await act.change(t, PLUS)).toBe('billing_off')
        expect(polar.requests).toEqual([])
    })

    test('an Account deleted while its checkout opens can’t pay and leaves no customer', async () => {
        const t = setup()
        polar.beforeClerk = async () => {
            await t.mutation(internal.clerk.forgetAccountPlan, {
                accountId: BUYER,
                eventAt: Date.now(),
            })
        }
        expect(await act.checkout(t)).toBe('billing_unavailable')
        expect(polar.customers).toEqual([])
        expect(
            polar.calls('POST').filter(({ path }) => path === '/v1/checkouts/')
        ).toEqual([])
    })

    test('one Account can’t use up what Polar allows everyone', async () => {
        const t = setup()
        for (let call = 0; call < 20; call += 1) await act.refresh(t)
        const asked = polar.requests.length
        expect(await act.refresh(t)).toBe('billing_busy')
        expect(polar.requests).toHaveLength(asked)
        vi.advanceTimersByTime(60_000)
        expect(await act.refresh(t)).toBeNull()
    })

    test('needs a signed-in Account', async () => {
        const t = setup()
        await expect(
            t.action(api.billing.checkout, { ...offer(CLOUD), returnTo: PAGE })
        ).rejects.toThrow('Not authenticated')
    })

    test.each([
        ['http://localhost:3001/plan', true],
        ['http://127.0.0.1:3001/plan', true],
        ['http://app.nemu.test/plan', false],
        ['javascript:alert(1)', false],
        ['https://someone:secret@app.nemu.test/plan', false],
        ['/plan', false],
    ])('returning to %s is allowed: %s', async (returnTo, allowed) => {
        const t = setup()
        const outcome = await act.checkout(t, CLOUD, returnTo)
        expect(outcome === 'billing_unavailable').toBe(!allowed)
    })
})

describe('Whose email it is', () => {
    test('a customer with the email and no Account becomes this Account’s', async () => {
        const t = setup()
        const customer = polar.customer(null, 'buyer@example.com')

        expect(await act.checkout(t)).toHaveProperty('url')

        expect(customer.external_id).toBe(BUYER)
        expect(polar.calls('POST').at(-1)?.body).toMatchObject({
            customer_id: customer.id,
        })
    })

    test('a customer with the email of another Account is left alone', async () => {
        const t = setup()
        const customer = polar.customer('user_other', 'buyer@example.com')

        expect(await act.checkout(t)).toBe('billing_email_taken')

        expect(customer.external_id).toBe('user_other')
        expect(polar.calls('PATCH')).toEqual([])
    })

    test.each([
        ['unverified', 'buyer@example.com', false, 'billing_email_unverified'],
        ['unable to get mail', 'a@b.invalid', true, 'billing_email_unusable'],
    ])('an email that is %s opens no checkout', async (_, email, verified, code) => {
        const t = setup()
        polar.clerkEmails[BUYER] = { email, verified }

        expect(await act.checkout(t)).toBe(code)

        expect(
            polar.calls('POST').filter(({ path }) => path === '/v1/checkouts/')
        ).toEqual([])
    })

    test('an Account Clerk no longer has can’t buy', async () => {
        const t = setup()
        polar.clerkEmails = {}
        expect(await act.checkout(t)).toBe('billing_unavailable')
        expect(polar.customers).toEqual([])
    })

    test('a customer another checkout made at the same moment is used', async () => {
        const t = setup()
        const [first, second] = await Promise.all([
            act.checkout(t),
            act.checkout(t, PLUS),
        ])
        expect([first, second]).toEqual([
            { url: expect.any(String) },
            { url: expect.any(String) },
        ])
        expect(polar.customers).toHaveLength(1)
    })
})

describe('What Polar sells', () => {
    const cheaper = nemuProduct(CLOUD)
    test.each<[string, () => void]>([
        [
            'nothing for that Plan',
            () => {
                polar.products = [otherAppProduct]
            },
        ],
        [
            'only an archived product',
            () => {
                polar.products = [nemuProduct(CLOUD, { is_archived: true })]
            },
        ],
        [
            'two products for it',
            () => {
                polar.products.push(nemuProduct(CLOUD, { id: 'duplicate' }))
            },
        ],
        [
            'it at another price',
            () => {
                polar.products = [
                    {
                        ...cheaper,
                        prices: [{ ...cheaper.prices[0], price_amount: 600 }],
                    },
                ]
            },
        ],
        [
            'it in another currency',
            () => {
                polar.products = [
                    {
                        ...cheaper,
                        prices: [
                            { ...cheaper.prices[0], price_currency: 'eur' },
                        ],
                    },
                ]
            },
        ],
        [
            'it with a metered price on top',
            () => {
                polar.products = [
                    {
                        ...cheaper,
                        prices: [
                            ...cheaper.prices,
                            { amount_type: 'metered_unit', is_archived: false },
                        ],
                    },
                ]
            },
        ],
    ])('is refused and logged when it has %s', async (_, arrange) => {
        const t = setup()
        arrange()

        expect(await act.checkout(t)).toBe('billing_unavailable')

        expect(polar.calls('POST')).toEqual([])
        expect(log).toHaveBeenCalled()
    })

    test('products past the first page are found', async () => {
        const t = setup()
        polar.products = [
            ...Array.from({ length: 120 }, (_, index) => ({
                ...otherAppProduct,
                id: `other-${index}`,
            })),
            nemuProduct(CLOUD),
        ]
        expect(await act.checkout(t)).toHaveProperty('url')
    })

    test.each([
        ['POLAR_SERVER', ''],
        ['POLAR_SERVER', 'live'],
        ['POLAR_ACCESS_TOKEN', ''],
    ])('nothing is sold with %s set to "%s"', async (name, value) => {
        const t = setup()
        vi.stubEnv(name, value)
        expect(await act.checkout(t)).toBe('billing_unavailable')
        expect(polar.requests).toEqual([])
    })
})

describe('Changing a Plan', () => {
    test.each([
        ['a higher Plan', CLOUD, PLUS],
        ['the same Plan by the year', CLOUD, CLOUD_YEARLY],
        ['a higher Plan by the month', CLOUD_YEARLY, PLUS],
    ])('%s starts and is charged now', async (_, from, to) => {
        const t = setup()
        const paid = polar.subscribe(BUYER, from)

        expect(await act.change(t, to)).toBeNull()

        expect(polar.calls('PATCH')).toEqual([
            {
                path: `/v1/subscriptions/${paid.id}`,
                body: {
                    product_id: `${to.plan}-${to.interval}`,
                    proration_behavior: 'invoice',
                },
            },
        ])
        expect(await view(t)).toEqual({
            plan: to.plan,
            subscription: {
                interval: to.interval,
                status: 'active',
                periodEnd: paid.current_period_end,
                ending: false,
                next: null,
            },
        })
    })

    test.each([
        ['a lower Plan', PLUS, CLOUD],
        ['the same Plan by the month', CLOUD_YEARLY, CLOUD],
    ])('%s waits for the paid period to end, without a gap', async (_, from, to) => {
        const t = setup()
        const paid = polar.subscribe(BUYER, from)

        expect(await act.change(t, to)).toBeNull()

        expect(polar.calls('PATCH')[0]?.body).toMatchObject({
            proration_behavior: 'next_period',
        })
        expect(await view(t)).toEqual({
            plan: from.plan,
            subscription: {
                interval: from.interval,
                status: 'active',
                periodEnd: paid.current_period_end,
                ending: false,
                next: to,
            },
        })

        const started = {
            plan: to.plan,
            subscription: {
                interval: to.interval,
                status: 'active',
                periodEnd: null,
                ending: false,
                next: null,
            },
        }
        vi.setSystemTime(paid.current_period_end)
        expect(await view(t)).toEqual(started)
        await t.mutation(internal.plans.expireAccountPlan, {
            accountId: BUYER,
        })
        expect(await view(t)).toEqual(started)
    })

    test('a scheduled change can be replaced, and choosing the Plan you have drops it', async () => {
        const t = setup()
        polar.subscribe(BUYER, PLUS_YEARLY)
        await act.change(t, CLOUD)
        await act.change(t, PLUS)
        expect((await view(t)).subscription?.next).toEqual(PLUS)

        await act.change(t, PLUS_YEARLY)

        expect((await view(t)).subscription?.next).toBeNull()
        expect(polar.calls('PATCH').at(-1)?.body).toEqual({
            pending_update: null,
        })
    })

    test('asking twice charges once', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        await act.change(t, PLUS)
        expect(await act.change(t, PLUS)).toBeNull()
        await act.change(t, CLOUD)
        expect(await act.change(t, CLOUD)).toBeNull()
        expect(polar.calls('PATCH')).toHaveLength(2)
    })

    test('a declined card changes nothing', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        polar.cardDeclined = true
        expect(await act.change(t, PLUS)).toBe('payment_failed')
        expect((await view(t)).plan).toBe('supporter')
    })

    test('is refused without a subscription, while one is ending and while one is unpaid', async () => {
        const t = setup()
        expect(await act.change(t, PLUS)).toBe('no_subscription')
        const paid = polar.subscribe(BUYER, CLOUD, {
            cancel_at_period_end: true,
        })
        expect(await act.change(t, PLUS)).toBe('plan_ending')
        Object.assign(paid, { status: 'past_due', cancel_at_period_end: false })
        expect(await act.change(t, PLUS)).toBe('payment_due')
        expect(polar.calls('PATCH')).toEqual([])
    })

    test('is refused when the new price is not the one on the page', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        for (const product of polar.products) {
            for (const price of product.prices) price.price_amount = 9_900
        }
        expect(await act.change(t, PLUS)).toBe('billing_unavailable')
        expect(polar.calls('PATCH')).toEqual([])
    })

    test('is refused when it would charge now though the page said it wouldn’t', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        expect(await act.change(t, CLOUD_YEARLY, false)).toBe('plan_changed')
        expect(await act.change(t, PLUS, false)).toBe('plan_changed')
        expect(polar.calls('PATCH')).toEqual([])
        expect((await view(t)).plan).toBe('supporter')
    })

    test('is not reported as failed when Polar goes down right after it', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        polar.beforeList = async () => {
            polar.beforeList = async () => {
                polar.down = true
            }
        }
        expect(await act.change(t, PLUS)).toBeNull()
        expect((await view(t)).plan).toBe('whale')
        expect(polar.calls('PATCH')).toHaveLength(1)
    })

    test('shows at once even when Polar’s list lags behind', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        await act.refresh(t)
        polar.staleLists = true
        await act.change(t, PLUS)
        expect((await view(t)).plan).toBe('whale')
    })
})

describe('Ending and keeping a Plan', () => {
    test('a canceled Plan stays until the paid period ends, then is gone', async () => {
        const t = setup()
        const paid = polar.subscribe(BUYER, CLOUD)

        expect(await act.cancel(t)).toBeNull()
        expect(await act.cancel(t)).toBeNull()

        expect(polar.calls('PATCH')).toHaveLength(1)
        expect(await view(t)).toEqual({
            plan: 'supporter',
            subscription: {
                interval: 'month',
                status: 'active',
                periodEnd: paid.current_period_end,
                ending: true,
                next: null,
            },
        })

        await t.finishAllScheduledFunctions(() =>
            vi.advanceTimersByTime(31 * DAY)
        )
        expect(await stored(t)).toMatchObject([{ plan: 'community' }])
        expect(await view(t)).toEqual({ plan: 'community', subscription: null })
    })

    test('keeping it undoes the cancellation and the change scheduled before it', async () => {
        const t = setup()
        polar.subscribe(BUYER, PLUS)
        await act.change(t, CLOUD)
        await act.cancel(t)
        expect((await view(t)).subscription).toMatchObject({
            ending: true,
            next: null,
        })

        expect(await act.keep(t)).toBeNull()
        expect(await act.keep(t)).toBeNull()

        expect(
            polar
                .calls('PATCH')
                .slice(2)
                .map(({ body }) => body)
        ).toEqual([{ cancel_at_period_end: false }, { pending_update: null }])
        expect(await view(t)).toMatchObject({
            plan: 'whale',
            subscription: { ending: false, next: null },
        })
    })

    test('a kept Plan doesn’t end when the canceled period does', async () => {
        const t = setup()
        const paid = polar.subscribe(BUYER, PLUS)
        await act.cancel(t)
        await act.keep(t)
        paid.current_period_end += 30 * DAY
        await t.finishAllScheduledFunctions(() =>
            vi.advanceTimersByTime(31 * DAY)
        )
        expect((await view(t)).plan).toBe('whale')
    })

    test('canceling an unpaid Plan stops Polar from trying the card again', async () => {
        const t = setup()
        const unpaid = polar.subscribe(BUYER, PLUS, { status: 'past_due' })

        expect(await act.cancel(t)).toBeNull()

        expect(polar.calls('DELETE').map(({ path }) => path)).toEqual([
            `/v1/subscriptions/${unpaid.id}`,
        ])
        expect(await view(t)).toEqual({ plan: 'community', subscription: null })
    })

    test('a mistake in a Polar product never stops someone from canceling', async () => {
        const t = setup()
        const paid = polar.subscribe(BUYER, PLUS)
        await act.change(t, CLOUD)
        const broken = { metadata: { nemu_plan: 'mega' } }
        polar.products = polar.products.map((one) => ({ ...one, ...broken }))
        expect(await act.keep(t)).toBeNull()
        expect(paid.pending_update).toBeNull()

        paid.product = nemuProduct(PLUS, broken)
        expect(await act.cancel(t)).toBeNull()

        expect(paid.cancel_at_period_end).toBe(true)
        expect(log).toHaveBeenCalled()
    })

    test('an unpaid Plan that was canceled gives nothing, and the better paid one counts', async () => {
        const t = setup()
        const unpaid = polar.subscribe(BUYER, PLUS, {
            status: 'past_due',
            cancel_at_period_end: true,
        })
        await act.refresh(t)
        expect((await view(t)).subscription).toMatchObject({
            status: 'past_due',
            ending: true,
            periodEnd: unpaid.current_period_end,
        })
        polar.subscribe(BUYER, CLOUD)
        await act.refresh(t)
        expect((await view(t)).plan).toBe('supporter')
        polar.subscribe(BUYER, PLUS)
        await act.refresh(t)
        expect((await view(t)).plan).toBe('whale')
    })

    test('canceling ends every Nemu subscription, never another app’s', async () => {
        const t = setup()
        const first = polar.subscribe(BUYER, CLOUD)
        const second = polar.subscribe(BUYER, PLUS)
        const other = polar.subscribe(BUYER, otherAppProduct)

        await act.cancel(t)

        expect(
            [first, second, other].map((one) => one.cancel_at_period_end)
        ).toEqual([true, true, false])
        expect(log.mock.calls.flat().join()).toContain(
            'One customer pays for 2 Nemu subscriptions'
        )
    })

    test('canceling, keeping, refreshing and the portal work with the switch off', async () => {
        const t = setup()
        vi.stubEnv('PLANS_BILLING', '')
        polar.subscribe(BUYER, CLOUD)

        expect(await act.refresh(t)).toBeNull()
        expect(await act.cancel(t)).toBeNull()
        expect(await act.keep(t)).toBeNull()
        expect(await act.portal(t)).toEqual({
            url: 'https://sandbox.polar.sh/nemu/portal?token=t',
        })
        expect(polar.calls('POST').at(-1)?.body).toEqual({
            customer_id: 'customer-1',
            return_url: PAGE,
        })
    })

    test('need a subscription', async () => {
        const t = setup()
        expect(await act.cancel(t)).toBe('no_subscription')
        expect(await act.keep(t)).toBe('no_subscription')
        expect(await act.portal(t)).toBe('no_subscription')
        expect(await stored(t)).toEqual([])
    })
})

describe('The Polar webhook', () => {
    test('a renewal moves the period on', async () => {
        const t = setup()
        const paid = polar.subscribe(BUYER, CLOUD)
        await deliver(t)
        vi.setSystemTime(paid.current_period_end + 1)
        expect(await view(t)).toMatchObject({
            plan: 'supporter',
            subscription: { periodEnd: null, ending: false },
        })

        paid.current_period_end += 30 * DAY
        await deliver(t)

        expect((await view(t)).subscription?.periodEnd).toBe(
            paid.current_period_end
        )
    })

    test('an unpaid renewal gives nothing until it is paid', async () => {
        const t = setup()
        const paid = polar.subscribe(BUYER, PLUS)
        await deliver(t)

        paid.status = 'past_due'
        await deliver(t)
        expect(await view(t)).toMatchObject({
            plan: 'community',
            subscription: { interval: 'month', status: 'past_due' },
        })

        paid.status = 'active'
        await deliver(t)
        expect(await view(t)).toMatchObject({
            plan: 'whale',
            subscription: { status: 'active' },
        })
    })

    test.each([
        ['trialing', 'whale'],
        ['canceled', 'community'],
        ['unpaid', 'community'],
        ['paused', 'community'],
        ['trial_ended', 'community'],
        ['incomplete', 'community'],
        ['incomplete_expired', 'community'],
        ['something_new', 'community'],
    ])('a subscription that becomes %s gives %s', async (status, plan) => {
        const t = setup()
        const paid = polar.subscribe(BUYER, PLUS)
        await deliver(t)
        paid.status = status
        await deliver(t)
        expect((await view(t)).plan).toBe(plan)
    })

    test('a read that started earlier never replaces a newer one', async () => {
        const t = setup()
        const paid = polar.subscribe(BUYER, PLUS)
        await deliver(t)
        let held = true
        polar.beforeList = async () => {
            if (!held) return
            held = false
            vi.advanceTimersByTime(10)
            paid.status = 'canceled'
            await deliver(t)
        }

        expect(await deliver(t)).toBe(200)

        expect((await view(t)).plan).toBe('community')
    })

    test('a subscription Polar lists for someone else never counts', async () => {
        const t = setup()
        polar.ignoresFilters = true
        polar.subscribe('someone-else', PLUS)
        await act.refresh(t)
        expect(await act.cancel(t)).toBe('no_subscription')
        expect(await stored(t)).toEqual([])
    })

    test('another app’s product Nemu can’t read stops nothing', async () => {
        const t = setup()
        const odd = { ...otherAppProduct, prices: null as never }
        polar.products.push(odd)
        expect(await act.checkout(t)).toHaveProperty('url')
        polar.subscribe(BUYER, odd)
        polar.subscribe(BUYER, PLUS)
        expect(await deliver(t)).toBe(200)
        expect((await view(t)).plan).toBe('whale')
    })

    test('a Plan that isn’t ours to sell changes nothing', async () => {
        const t = setup()
        polar.subscribe(BUYER, otherAppProduct)
        polar.subscribe('someone-else', otherAppProduct)

        for (const event of [
            subscriptionEvent('someone-else', otherAppProduct),
            subscriptionEvent(null),
            { type: 'order.paid', data: {} },
            { type: 'subscription.updated', data: {} },
            ['not', 'an', 'event'],
        ]) {
            expect(await deliver(t, event)).toBe(200)
        }
        expect(polar.requests).toEqual([])
        expect(await deliver(t)).toBe(200)
        expect(await stored(t)).toEqual([])
    })

    test.each([
        ['an unknown Plan', { metadata: { nemu_plan: 'mega' } }],
        ['a week', { recurring_interval: 'week' }],
        ['three months', { recurring_interval_count: 3 }],
    ])('a product for %s is logged, and the Plan stays', async (_, fields) => {
        const t = setup()
        const paid = polar.subscribe(BUYER, PLUS)
        await deliver(t)

        paid.product = nemuProduct(PLUS, fields)
        expect(await deliver(t)).toBe(200)

        expect(log).toHaveBeenCalled()
        expect((await view(t)).plan).toBe('whale')
    })

    test('asks for a retry while Polar is down, and leaves the Plan alone', async () => {
        const t = setup()
        polar.subscribe(BUYER, PLUS)
        await deliver(t)

        polar.down = true
        expect(await deliver(t)).toBe(500)
        expect(await act.refresh(t)).toBe('billing_unavailable')
        polar.down = false
        polar.answers = [new Response('oops', { status: 502 })]
        expect(await deliver(t)).toBe(500)

        expect((await view(t)).plan).toBe('whale')
    })

    test('a deleted Account that pays anyway gets no Plan and stops paying', async () => {
        const t = setup()
        await t.mutation(internal.clerk.forgetAccountPlan, {
            accountId: BUYER,
            eventAt: Date.now(),
        })
        const paid = polar.subscribe(BUYER, PLUS)
        expect(await deliver(t)).toBe(200)
        expect(paid.status).toBe('canceled')
        expect(polar.customers).toEqual([])
        expect(await stored(t)).toEqual([])
    })

    test('refuses what Polar did not sign', async () => {
        const t = setup()
        for (const options of [
            { signature: 'v1,AAAA' },
            { key: new Uint8Array(32).fill(6) },
            { timestamp: Math.floor(Date.now() / 1000) - 6 * 60 },
        ]) {
            expect(await deliver(t, subscriptionEvent(), options)).toBe(401)
        }
        const fromClerk = await t.fetch(
            '/polar/webhook',
            await signedRequest('svix', subscriptionEvent())
        )
        expect(fromClerk.status).toBe(401)
        vi.stubEnv('POLAR_WEBHOOK_SECRET', '')
        expect(await deliver(t)).toBe(503)
        expect(polar.requests).toEqual([])
    })
})

describe('Reconciling with Polar', () => {
    const OLD = 'user_clerk_billing'

    async function oldClerkPlan(t: TestConvex) {
        await t.run(async (ctx) => {
            await ctx.db.insert('accountPlans', {
                accountId: OLD,
                plan: 'whale',
                eventAt: START - DAY,
                updatedAt: START - DAY,
            })
        })
    }

    const reconcile = (t: TestConvex) => t.action(internal.polar.reconcile, {})

    test('heals missed webhooks both ways and reports what it can’t explain', async () => {
        const t = setup()
        await oldClerkPlan(t)
        const ended = polar.subscribe('user_ended', PLUS)
        await deliver(t, subscriptionEvent('user_ended'))
        ended.status = 'canceled'
        polar.subscribe('user_missed', CLOUD)
        polar.subscribe('user_broken', {
            ...nemuProduct(CLOUD),
            id: 'broken',
            metadata: { nemu_plan: 'mega' },
        })
        polar.products.push(nemuProduct(CLOUD, { id: 'broken' }))
        polar.subscribe('someone-else', otherAppProduct)

        expect(await reconcile(t)).toEqual({
            checked: 3,
            changed: [
                {
                    accountId: 'user_missed',
                    before: 'community',
                    after: 'supporter',
                },
                {
                    accountId: 'user_ended',
                    before: 'whale',
                    after: 'community',
                },
            ],
            failed: [
                {
                    accountId: 'user_broken',
                    error: 'Polar product broken names no Plan Nemu sells',
                },
            ],
            unknownToPolar: [OLD],
        })
        expect((await reconcile(t)).changed).toEqual([])
    })

    test('a Plan from Clerk Billing survives the cron, a refresh and the webhook, until its Account buys here', async () => {
        const t = setup()
        await oldClerkPlan(t)
        const plan = async () => (await stored(t))[0]?.plan

        await t.action(internal.polar.reconcileDaily, {})
        await as(t, OLD).action(api.billing.refresh, {})
        await deliver(t, subscriptionEvent(OLD))
        expect(await plan()).toBe('whale')

        const paid = polar.subscribe(OLD, CLOUD)
        await deliver(t, subscriptionEvent(OLD))
        expect(await plan()).toBe('supporter')
        paid.status = 'canceled'
        await t.action(internal.polar.reconcileDaily, {})
        expect(await plan()).toBe('community')
    })

    test('the cron says which Accounts it couldn’t check', async () => {
        const t = setup()
        polar.products.push(nemuProduct(CLOUD, { id: 'broken' }))
        polar.subscribe('user_broken', {
            ...nemuProduct(CLOUD, { id: 'broken' }),
            metadata: { nemu_plan: 'mega' },
        })
        await t.action(internal.polar.reconcileDaily, {})
        expect(log.mock.calls.flat().join()).toContain(
            'Couldn’t check 1 Accounts with Polar'
        )
    })

    test('reads every page', async () => {
        const t = setup()
        for (let index = 0; index < 130; index += 1) {
            polar.subscribe(`user_${index}`, CLOUD)
        }
        expect((await reconcile(t)).checked).toBe(130)
        expect(await stored(t)).toHaveLength(130)
    })

    test('waits as long as Polar asks when it goes too fast', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        polar.answers = [
            Response.json(
                { error: 'RateLimited' },
                { status: 429, headers: { 'Retry-After': '20' } }
            ),
        ]
        const running = reconcile(t)
        await vi.advanceTimersByTimeAsync(19_000)
        expect(polar.requests).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(2_000)
        expect((await running).changed).toHaveLength(1)
    })

    test('the cron does nothing without a token, and never stops a Plan when Polar is down', async () => {
        const t = setup()
        polar.subscribe(BUYER, CLOUD)
        await deliver(t)
        polar.down = true
        await expect(
            t.action(internal.polar.reconcileDaily, {})
        ).rejects.toThrow('Polar did not answer')
        polar.requests = []
        vi.stubEnv('POLAR_ACCESS_TOKEN', '')
        expect(await t.action(internal.polar.reconcileDaily, {})).toBeNull()
        expect(polar.requests).toEqual([])
        expect((await view(t)).plan).toBe('supporter')
    })
})
