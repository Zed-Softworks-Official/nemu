import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { accountPlan } from '../lib/plans'
import { internal } from './_generated/api'
import { DELETION_KEPT_MS } from './clerk'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef'
const OWNER = 'user_owner'
const DAY = 24 * 60 * 60 * 1000
const SECRET_BYTES = new Uint8Array(32).fill(5)
const SECRET = `whsec_${btoa(String.fromCharCode(...SECRET_BYTES))}`

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
    vi.stubEnv('CLERK_WEBHOOK_SECRET', SECRET)
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

async function sign(
    id: string,
    timestamp: number,
    body: string,
    key = SECRET_BYTES
): Promise<string> {
    const hmac = await crypto.subtle.importKey(
        'raw',
        key,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    )
    const mac = await crypto.subtle.sign(
        'HMAC',
        hmac,
        new TextEncoder().encode(`${id}.${timestamp}.${body}`)
    )
    return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`
}

let eventCount = 0

async function deliver(
    t: TestConvex,
    event: unknown,
    options: {
        timestamp?: number
        key?: Uint8Array<ArrayBuffer>
        signature?: string
    } = {}
) {
    eventCount += 1
    const body = JSON.stringify(event)
    const id = `msg_${eventCount}`
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000)
    const signature =
        options.signature ?? (await sign(id, timestamp, body, options.key))
    const response = await t.fetch('/clerk/webhook', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'svix-id': id,
            'svix-timestamp': String(timestamp),
            'svix-signature': `v1,bm90LWl0 ${signature}`,
        },
        body,
    })
    return { status: response.status, body: await response.json() }
}

type Item = { status: string; slug: string } & Record<string, unknown>

function subscription(
    type: string,
    items: Item[],
    userId = OWNER,
    timestamp = Date.now()
) {
    return {
        type,
        object: 'event',
        timestamp,
        data: {
            object: 'commerce_subscription',
            payer: { user_id: userId },
            items: items.map(({ slug, ...item }) => ({
                ...item,
                plan: { slug, name: slug },
            })),
        },
    }
}

function userDeleted(userId = OWNER, timestamp = Date.now()) {
    return {
        type: 'user.deleted',
        object: 'event',
        timestamp,
        data: { id: userId, object: 'user', deleted: true },
    }
}

async function planRowOf(t: TestConvex, accountId = OWNER) {
    return await t.run(
        async (ctx) =>
            await ctx.db
                .query('accountPlans')
                .withIndex('by_account', (q) => q.eq('accountId', accountId))
                .unique()
    )
}

async function planOf(t: TestConvex, accountId = OWNER) {
    return (await planRowOf(t, accountId))?.plan ?? null
}

async function planNowOf(t: TestConvex, accountId = OWNER) {
    return await t.run(async (ctx) => await accountPlan(ctx, accountId))
}

const asHome = (t: TestConvex) =>
    t.withIdentity({ subject: HOME, issuer: CONTROLLER_JWT_ISSUER })

async function seedOptedInHome(t: TestConvex) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId: HOME,
            publicKey: 'key',
            name: 'Home',
            registeredAt: Date.now(),
        })
        await ctx.db.insert('membershipRoutes', {
            controllerId: HOME,
            identityEpoch: 1,
            membershipId: 'membership-1',
            accountId: OWNER,
            state: 'active',
            role: 'owner',
            sequence: 1,
            accessClientIds: ['access-client-1'],
            signature: 'signature',
        })
    })
    await deliver(
        t,
        subscription('subscription.created', [
            { status: 'active', slug: 'supporter' },
        ])
    )
    const optIn = await asHome(t).fetch('/backups/opt-in', {
        method: 'POST',
        body: JSON.stringify({ on: true }),
    })
    expect(optIn.status).toBe(200)
}

async function lapsedAt(t: TestConvex) {
    return await t.run(
        async (ctx) =>
            (await ctx.db.query('cloudBackupHomes').first())?.lapsedAt ?? null
    )
}

describe('The Clerk webhook', () => {
    test('maps the best active plan slug to the Account’s Plan', async () => {
        const t = setup()

        for (const [type, items, plan] of [
            [
                'subscription.created',
                [{ status: 'active', slug: 'supporter' }],
                'supporter',
            ],
            [
                'subscription.updated',
                [
                    { status: 'active', slug: 'supporter' },
                    { status: 'active', slug: 'whale' },
                ],
                'whale',
            ],
            [
                'subscription.active',
                [
                    { status: 'ended', slug: 'whale' },
                    { status: 'active', slug: 'free_user' },
                ],
                'community',
            ],
            [
                'subscription.pastDue',
                [{ status: 'past_due', slug: 'whale' }],
                'community',
            ],
        ] as const) {
            expect(
                await deliver(t, subscription(type, [...items])),
                type
            ).toEqual({ status: 200, body: { ok: true } })
            expect(await planOf(t), type).toBe(plan)
        }
    })

    test('maps every Clerk slug to its Plan', async () => {
        const t = setup()

        for (const [slug, plan] of [
            ['supporter', 'supporter'],
            ['community', 'community'],
            ['nemu-cloud', 'supporter'],
            ['free_user', 'community'],
            ['whale', 'whale'],
            ['nemu-cloud-plus', 'whale'],
        ] as const) {
            expect(
                await deliver(
                    t,
                    subscription('subscription.updated', [
                        { status: 'active', slug },
                    ])
                ),
                slug
            ).toEqual({ status: 200, body: { ok: true } })
            expect(await planOf(t), slug).toBe(plan)
        }
    })

    test('an unknown active slug is refused for a retry and leaves the Account’s Plan alone', async () => {
        const t = setup()
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        await deliver(
            t,
            subscription('subscription.created', [
                { status: 'active', slug: 'whale' },
            ])
        )

        for (const items of [
            [{ status: 'active', slug: 'nemu-cloud-max' }],
            [
                { status: 'active', slug: 'community' },
                { status: 'active', slug: 'nemu-cloud-max' },
            ],
        ]) {
            log.mockClear()
            expect(
                await deliver(t, subscription('subscription.updated', items))
            ).toEqual({ status: 503, body: { error: 'unknown_plan' } })
            expect(await planOf(t)).toBe('whale')
            expect(log.mock.calls).toEqual([
                [
                    'Unknown Clerk plan slug',
                    { slug: 'nemu-cloud-max', svixId: `msg_${eventCount}` },
                ],
            ])
        }
    })

    test('an unknown slug that is no longer active does not hold up the event', async () => {
        const t = setup()
        await deliver(
            t,
            subscription('subscription.created', [
                { status: 'active', slug: 'whale' },
            ])
        )

        expect(
            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'ended', slug: 'nemu-cloud-max' },
                    { status: 'active', slug: 'supporter' },
                ])
            )
        ).toEqual({ status: 200, body: { ok: true } })
        expect(await planOf(t)).toBe('supporter')
    })

    test('a cancellation moves the Account to Community', async () => {
        const t = setup()
        await deliver(
            t,
            subscription('subscription.created', [
                { status: 'active', slug: 'nemu-cloud' },
            ])
        )

        expect(
            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'ended', slug: 'nemu-cloud' },
                ])
            )
        ).toEqual({ status: 200, body: { ok: true } })
        expect(await planOf(t)).toBe('community')
    })

    test('user.deleted forgets the Account’s Plan', async () => {
        const t = setup()
        await deliver(
            t,
            subscription('subscription.created', [
                { status: 'active', slug: 'whale' },
            ])
        )

        await deliver(t, userDeleted())

        expect(await planOf(t)).toBeNull()
    })

    test('user.deleted forgets which Homes the Account chose, and no other Account’s', async () => {
        const t = setup()
        await t.run(async (ctx) => {
            for (const accountId of [OWNER, 'user_other']) {
                await ctx.db.insert('hostedHomes', {
                    accountId,
                    controllerId: HOME,
                    rank: 0,
                })
            }
        })

        await deliver(t, userDeleted())
        await deliver(t, userDeleted())

        const left = await t.run(
            async (ctx) => await ctx.db.query('hostedHomes').collect()
        )
        expect(left.map((row) => row.accountId)).toEqual(['user_other'])
    })

    test('user.deleted forgets where to send the Account’s health alerts', async () => {
        const t = setup()
        for (const accountId of [OWNER, 'user_other']) {
            await t.run(async (ctx) => {
                await ctx.db.insert('healthPushTokens', {
                    accountId,
                    controllerId: 'nemu_0123456789abcdef',
                    accessClientId: `phone-of-${accountId}`,
                    expoPushToken: `ExponentPushToken[${accountId}]`,
                })
            })
        }

        await deliver(t, userDeleted())

        const left = await t.run((ctx) =>
            ctx.db.query('healthPushTokens').collect()
        )
        expect(left.map((row) => row.accountId)).toEqual(['user_other'])
    })

    test.each([
        ['older', -60_000],
        ['newer', 60_000],
    ])('a Plan event %s than the Account’s deletion does not bring its Plan back', async (_, offset) => {
        const t = setup()
        const deletedAt = Date.now()
        await deliver(
            t,
            subscription(
                'subscription.created',
                [{ status: 'active', slug: 'whale' }],
                OWNER,
                deletedAt - 120_000
            )
        )
        await deliver(t, userDeleted(OWNER, deletedAt))

        expect(
            await deliver(
                t,
                subscription(
                    'subscription.updated',
                    [{ status: 'active', slug: 'whale' }],
                    OWNER,
                    deletedAt + offset
                )
            )
        ).toEqual({ status: 200, body: { ok: true } })
        expect(await planOf(t)).toBeNull()
    })

    test('forgets a deletion once Clerk’s retry window has passed', async () => {
        const t = setup()
        await deliver(t, userDeleted(OWNER, Date.now()))
        const deletions = () =>
            t.run(
                async (ctx) => await ctx.db.query('deletedAccounts').collect()
            )

        vi.advanceTimersByTime(DELETION_KEPT_MS - 1_000)
        await t.mutation(internal.clerk.pruneDeletedAccounts, {})
        expect(await deletions()).toHaveLength(1)

        vi.advanceTimersByTime(2_000)
        await t.mutation(internal.clerk.pruneDeletedAccounts, {})
        expect(await deletions()).toHaveLength(0)
    })

    test('a late event older than the Plan it would replace is ignored', async () => {
        const t = setup()
        const earlier = Date.now() - 60_000
        await deliver(
            t,
            subscription(
                'subscription.updated',
                [{ status: 'active', slug: 'whale' }],
                OWNER,
                Date.now()
            )
        )

        expect(
            await deliver(
                t,
                subscription(
                    'subscription.created',
                    [{ status: 'active', slug: 'supporter' }],
                    OWNER,
                    earlier
                )
            )
        ).toEqual({ status: 200, body: { ok: true } })
        expect(await planOf(t)).toBe('whale')

        await deliver(
            t,
            subscription(
                'subscription.updated',
                [{ status: 'ended', slug: 'whale' }],
                OWNER,
                Date.now() + 1
            )
        )
        expect(await planOf(t)).toBe('community')
    })

    test('ignores other events', async () => {
        const t = setup()
        expect(
            await deliver(t, { type: 'user.created', data: { id: OWNER } })
        ).toEqual({ status: 200, body: { ok: true } })
        expect(await planOf(t)).toBeNull()
    })

    test('a Plan change re-evaluates every Home the Account owns', async () => {
        const t = setup()
        await seedOptedInHome(t)

        await deliver(
            t,
            subscription('subscription.updated', [
                { status: 'ended', slug: 'supporter' },
            ])
        )

        expect(await lapsedAt(t)).toBeGreaterThanOrEqual(Date.now())
        expect(await lapsedAt(t)).toBeLessThan(Date.now() + 1_000)
    })

    describe('item states', () => {
        const ends = () => Date.now() + 10 * DAY

        test.each([
            ['active', {}, 'supporter'],
            ['active', { is_free_trial: true }, 'supporter'],
            ['active', { period_end: 1 }, 'supporter'],
            ['trialing', { period_end: ends }, 'supporter'],
            ['trialing', { period_end: () => Date.now() }, 'community'],
            ['trialing', {}, 'community'],
            ['canceled', { period_end: ends }, 'supporter'],
            ['canceled', { period_end: () => Date.now() }, 'community'],
            ['canceled', { period_end: null }, 'community'],
            ['ended', { period_end: ends }, 'community'],
            ['expired', { period_end: ends }, 'community'],
            ['upcoming', { period_end: ends }, 'community'],
            ['past_due', { period_end: ends }, 'community'],
            ['abandoned', { period_end: ends }, 'community'],
            ['incomplete', { period_end: ends }, 'community'],
        ] as const)('%s %o gives %s', async (status, fields, plan) => {
            const t = setup()
            const item = Object.fromEntries(
                Object.entries(fields).map(([name, value]) => [
                    name,
                    typeof value === 'function' ? value() : value,
                ])
            )

            expect(
                await deliver(
                    t,
                    subscription('subscription.updated', [
                        { status, slug: 'supporter', ...item },
                    ])
                )
            ).toEqual({ status: 200, body: { ok: true } })

            expect(await planNowOf(t)).toBe(plan)
        })

        test('a canceled Plan keeps its Home covered until the paid period ends, then starts the grace at the next sweep', async () => {
            const t = setup()
            await seedOptedInHome(t)
            const canceledAt = Date.now()
            const periodEnd = canceledAt + 10 * DAY
            await deliver(
                t,
                subscription('subscription.updated', [
                    {
                        status: 'canceled',
                        slug: 'supporter',
                        plan_period: 'month',
                        period_end: periodEnd,
                        canceled_at: canceledAt,
                    },
                    { status: 'upcoming', slug: 'free_user' },
                ])
            )
            const upload = async () =>
                (
                    await asHome(t).fetch('/backups/upload-url', {
                        method: 'POST',
                    })
                ).status

            vi.setSystemTime(periodEnd - 1_000)
            await t.mutation(internal.cloudBackups.sweep, {})
            expect(await planNowOf(t)).toBe('supporter')
            expect(await lapsedAt(t)).toBeNull()
            expect(await upload()).toBe(200)
            expect(await planRowOf(t)).toMatchObject({
                endsAt: periodEnd,
                subscription: {
                    interval: 'month',
                    status: 'active',
                    canceledAt,
                },
            })

            vi.setSystemTime(periodEnd)
            expect(await planNowOf(t)).toBe('community')
            await t.mutation(internal.cloudBackups.sweep, {})
            expect(await lapsedAt(t)).toBeGreaterThanOrEqual(periodEnd)
            expect(await upload()).toBe(403)
        })

        test('a canceled Plan is written off as its period ends, unless it was renewed', async () => {
            const t = setup()
            await seedOptedInHome(t)
            const periodEnd = ends()
            const canceled = subscription('subscription.updated', [
                { status: 'canceled', slug: 'whale', period_end: periodEnd },
            ])
            const expire = async () => {
                await t.mutation(internal.clerk.expireAccountPlan, {
                    accountId: OWNER,
                })
                return await planOf(t)
            }
            await deliver(t, canceled)
            expect(await expire()).toBe('whale')

            vi.setSystemTime(periodEnd)
            expect(await expire()).toBe('community')
            expect((await planRowOf(t))?.endsAt).toBeUndefined()
            expect(await lapsedAt(t)).not.toBeNull()
            await deliver(t, canceled)
            expect(await planNowOf(t)).toBe('community')

            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'active', slug: 'whale' },
                ])
            )
            expect(await expire()).toBe('whale')
        })

        test('subscribing again after a cancellation clears the end', async () => {
            const t = setup()
            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'canceled', slug: 'whale', period_end: ends() },
                ])
            )
            await deliver(
                t,
                subscription(
                    'subscription.updated',
                    [{ status: 'active', slug: 'whale' }],
                    OWNER,
                    Date.now() + 1
                )
            )

            vi.advanceTimersByTime(40 * DAY)
            expect(await planNowOf(t)).toBe('whale')
        })

        test('a deferred downgrade keeps the higher Plan until its period ends', async () => {
            const t = setup()
            const periodEnd = ends()
            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'upcoming', slug: 'supporter' },
                    {
                        status: 'canceled',
                        slug: 'whale',
                        period_end: periodEnd,
                    },
                ])
            )
            expect(await planNowOf(t)).toBe('whale')

            vi.setSystemTime(periodEnd)
            expect(await planNowOf(t)).toBe('supporter')
            await t.mutation(internal.clerk.expireAccountPlan, {
                accountId: OWNER,
            })
            expect(await planRowOf(t)).toMatchObject({
                plan: 'supporter',
                subscription: { status: 'active', canceledAt: null },
            })

            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'active', slug: 'supporter' },
                    { status: 'ended', slug: 'whale', period_end: periodEnd },
                ])
            )
            expect(await planNowOf(t)).toBe('supporter')
        })

        test('a downgrade whose payment fails ends the lower Plan too', async () => {
            const t = setup()
            const periodEnd = ends()
            await deliver(
                t,
                subscription('subscription.updated', [
                    { status: 'upcoming', slug: 'supporter' },
                    {
                        status: 'canceled',
                        slug: 'whale',
                        period_end: periodEnd,
                    },
                ])
            )
            vi.setSystemTime(periodEnd)
            expect(await planNowOf(t)).toBe('supporter')

            await deliver(
                t,
                subscription('subscription.pastDue', [
                    { status: 'past_due', slug: 'supporter' },
                    { status: 'ended', slug: 'whale', period_end: periodEnd },
                ])
            )
            expect(await planNowOf(t)).toBe('community')
        })

        test('a past due subscription is Community and says so', async () => {
            const t = setup()
            await deliver(
                t,
                subscription('subscription.pastDue', [
                    {
                        status: 'past_due',
                        slug: 'whale',
                        plan_period: 'annual',
                    },
                ])
            )

            expect(await planRowOf(t)).toMatchObject({
                plan: 'community',
                subscription: {
                    interval: 'annual',
                    status: 'past_due',
                    canceledAt: null,
                },
            })
        })

        test('an unknown slug still paid for after a cancellation is refused', async () => {
            const t = setup()
            vi.spyOn(console, 'error').mockImplementation(() => {})

            expect(
                await deliver(
                    t,
                    subscription('subscription.updated', [
                        {
                            status: 'canceled',
                            slug: 'nemu-cloud-max',
                            period_end: ends(),
                        },
                    ])
                )
            ).toEqual({ status: 503, body: { error: 'unknown_plan' } })
        })

        test('the same event delivered again, even after the period ended, changes nothing', async () => {
            const t = setup()
            const event = subscription('subscription.updated', [
                { status: 'canceled', slug: 'whale', period_end: ends() },
            ])
            await deliver(t, event)
            await deliver(t, event)
            expect(await planNowOf(t)).toBe('whale')
            expect(
                await t.run(async (ctx) =>
                    ctx.db.query('accountPlans').collect()
                )
            ).toHaveLength(1)

            vi.advanceTimersByTime(11 * DAY)
            expect(await planNowOf(t)).toBe('community')
            await deliver(t, event)
            expect(await planNowOf(t)).toBe('community')
        })

        test('an event about one item never replaces the Account’s Plan', async () => {
            const t = setup()
            await deliver(
                t,
                subscription('subscription.created', [
                    { status: 'active', slug: 'whale' },
                ])
            )

            for (const type of [
                'subscriptionItem.canceled',
                'subscriptionItem.ended',
                'subscriptionItem.active',
            ]) {
                expect(
                    await deliver(t, {
                        type,
                        object: 'event',
                        timestamp: Date.now() + 1,
                        data: {
                            status: 'ended',
                            plan: { slug: 'supporter' },
                            payer: { user_id: OWNER },
                        },
                    })
                ).toEqual({ status: 200, body: { ok: true } })
                expect(await planNowOf(t), type).toBe('whale')
            }
        })
    })

    test('refuses a bad signature, a wrong secret and a stale timestamp', async () => {
        const t = setup()
        const event = subscription('subscription.created', [
            { status: 'active', slug: 'whale' },
        ])

        for (const options of [
            { signature: 'v1,AAAA' },
            { key: new Uint8Array(32).fill(6) },
            { timestamp: Math.floor(Date.now() / 1000) - 6 * 60 },
            { timestamp: Math.floor(Date.now() / 1000) + 6 * 60 },
        ]) {
            expect(await deliver(t, event, options)).toEqual({
                status: 401,
                body: { error: 'bad_signature' },
            })
        }
        const unsigned = await t.fetch('/clerk/webhook', {
            method: 'POST',
            body: JSON.stringify(event),
        })
        expect(unsigned.status).toBe(401)
        expect(await planOf(t)).toBeNull()
    })

    test('refuses everything while no secret is configured', async () => {
        const t = setup()
        vi.stubEnv('CLERK_WEBHOOK_SECRET', '')

        expect(
            await deliver(
                t,
                subscription('subscription.created', [
                    { status: 'active', slug: 'whale' },
                ])
            )
        ).toEqual({ status: 503, body: { error: 'not_configured' } })
        expect(await planOf(t)).toBeNull()
    })

    test('refuses a signed body that is not an event', async () => {
        const t = setup()
        expect(await deliver(t, ['not', 'an', 'event'])).toEqual({
            status: 400,
            body: { error: 'malformed' },
        })
        expect(
            await deliver(t, {
                type: 'subscription.updated',
                data: { payer: {}, items: [] },
            })
        ).toEqual({ status: 400, body: { error: 'malformed' } })
    })
})

describe('Reconciling with Clerk', () => {
    const KEY = 'sk_test_reconcile'

    function clerkHas(
        accounts: Record<string, { status?: number; items?: Item[] } | null>
    ) {
        const requests: string[] = []
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            const { pathname, search } = new URL(url)
            requests.push(pathname + search)
            expect(new Headers(init.headers).get('Authorization')).toBe(
                `Bearer ${KEY}`
            )
            if (pathname === '/v1/users') {
                return Response.json(
                    Object.keys(accounts).map((id) => ({ id }))
                )
            }
            const [, , , id = '', ...rest] = pathname.split('/')
            const account = accounts[id]
            if (account === undefined) return new Response('', { status: 404 })
            if (rest.length === 0) return Response.json({ id })
            if (account === null) return new Response('', { status: 404 })
            if (account.status) {
                return new Response('', { status: account.status })
            }
            return Response.json({
                object: 'commerce_subscription',
                subscription_items: (account.items ?? []).map(
                    ({ slug, ...item }) => ({ ...item, plan: { slug } })
                ),
            })
        })
        return requests
    }

    beforeEach(() => {
        vi.stubEnv('CLERK_SECRET_KEY', KEY)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    test('brings every Account in line with Clerk and reports what changed', async () => {
        const t = setup()
        const periodEnd = Date.now() + 10 * DAY
        for (const [accountId, plan] of [
            ['user_missed_cancel', 'whale'],
            ['user_right', 'supporter'],
            ['user_failing', 'whale'],
            ['user_gone', 'whale'],
        ] as const) {
            await t.mutation(internal.clerk.setAccountPlan, {
                accountId,
                plan,
                eventAt: Date.now() - 1_000,
            })
        }
        clerkHas({
            user_missed_cancel: {
                items: [{ status: 'active', slug: 'free_user' }],
            },
            user_missed_purchase: {
                items: [
                    {
                        status: 'canceled',
                        slug: 'whale',
                        period_end: periodEnd,
                    },
                ],
            },
            user_right: { items: [{ status: 'active', slug: 'supporter' }] },
            user_no_subscription: null,
            user_failing: { status: 500 },
            user_unknown_plan: {
                items: [{ status: 'active', slug: 'nemu-cloud-max' }],
            },
        })

        expect(await t.action(internal.clerk.reconcile, {})).toEqual({
            checked: 6,
            changed: [
                {
                    accountId: 'user_missed_cancel',
                    before: 'whale',
                    after: 'community',
                },
                {
                    accountId: 'user_missed_purchase',
                    before: 'community',
                    after: 'whale',
                },
            ],
            failed: [
                { accountId: 'user_failing', error: 'Clerk answered 500' },
                {
                    accountId: 'user_unknown_plan',
                    error: 'Unknown Clerk plan slug nemu-cloud-max',
                },
            ],
            missing: ['user_gone'],
        })

        expect(await planRowOf(t, 'user_missed_purchase')).toMatchObject({
            plan: 'whale',
            endsAt: periodEnd,
        })
        expect(await planOf(t, 'user_failing')).toBe('whale')
        expect(await planOf(t, 'user_gone')).toBe('whale')
        expect((await t.action(internal.clerk.reconcile, {})).changed).toEqual(
            []
        )
    })

    test('can check one Account, and starts the grace of its Homes', async () => {
        const t = setup()
        await seedOptedInHome(t)
        const requests = clerkHas({ [OWNER]: { items: [] }, user_other: null })

        expect(
            await t.action(internal.clerk.reconcile, { accountId: OWNER })
        ).toEqual({
            checked: 1,
            changed: [
                { accountId: OWNER, before: 'supporter', after: 'community' },
            ],
            failed: [],
            missing: [],
        })
        expect(requests).toEqual([
            `/v1/users/${OWNER}`,
            `/v1/users/${OWNER}/billing/subscription`,
        ])
        expect(await lapsedAt(t)).not.toBeNull()
        expect(
            await t.action(internal.clerk.reconcile, { accountId: 'user_gone' })
        ).toEqual({
            checked: 0,
            changed: [],
            failed: [],
            missing: ['user_gone'],
        })
    })

    test('an event from before it is late, one from after it still counts', async () => {
        const t = setup()
        clerkHas({ [OWNER]: { items: [{ status: 'active', slug: 'whale' }] } })
        const earlier = Date.now() - 1_000
        await t.action(internal.clerk.reconcile, {})

        const ended = (timestamp: number) =>
            subscription(
                'subscription.updated',
                [{ status: 'ended', slug: 'whale' }],
                OWNER,
                timestamp
            )
        await deliver(t, ended(earlier))
        expect(await planNowOf(t)).toBe('whale')
        await deliver(t, ended(Date.now() + 1_000))
        expect(await planNowOf(t)).toBe('community')
    })

    test('changes nothing without Clerk’s secret key', async () => {
        const t = setup()
        vi.stubEnv('CLERK_SECRET_KEY', '')
        await t.mutation(internal.clerk.setAccountPlan, {
            accountId: OWNER,
            plan: 'whale',
            eventAt: Date.now(),
        })

        await expect(t.action(internal.clerk.reconcile, {})).rejects.toThrow(
            'CLERK_SECRET_KEY is not set'
        )
        expect(await planNowOf(t)).toBe('whale')
    })
})
