import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
    type FakePolar,
    fakePolar,
    otherAppProduct,
    signedRequest,
    WEBHOOK_SECRET,
} from '../lib/testing'
import { internal } from './_generated/api'
import { DELETION_KEPT_MS } from './clerk'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef'
const OWNER = 'user_owner'

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

let polar: FakePolar

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
    vi.stubEnv('CLERK_WEBHOOK_SECRET', WEBHOOK_SECRET)
    polar = fakePolar()
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

async function deliver(t: TestConvex, event: unknown, options = {}) {
    const response = await t.fetch(
        '/clerk/webhook',
        await signedRequest('svix', event, options)
    )
    return { status: response.status, body: await response.json() }
}

function userDeleted(userId = OWNER, timestamp = Date.now()) {
    return {
        type: 'user.deleted',
        object: 'event',
        timestamp,
        data: { id: userId, object: 'user', deleted: true },
    }
}

async function setPlan(t: TestConvex, eventAt = Date.now()) {
    await t.mutation(internal.plans.setAccountPlan, {
        accountId: OWNER,
        plan: 'whale',
        eventAt,
    })
}

async function planOf(t: TestConvex) {
    const rows = await t.run(
        async (ctx) => await ctx.db.query('accountPlans').collect()
    )
    return rows.find((row) => row.accountId === OWNER)?.plan ?? null
}

describe('The Clerk webhook', () => {
    test('user.deleted forgets the Account’s Plan', async () => {
        const t = setup()
        await setPlan(t)

        expect(await deliver(t, userDeleted())).toEqual({
            status: 200,
            body: { ok: true },
        })

        expect(await planOf(t)).toBeNull()
    })

    test('user.deleted ends the subscription and erases the Polar customer', async () => {
        const t = setup()
        const paid = polar.subscribe(OWNER, {
            plan: 'whale',
            interval: 'month',
        })
        polar.customer('user_other')

        await deliver(t, userDeleted())
        expect(await deliver(t, userDeleted())).toMatchObject({ status: 200 })

        expect(paid.status).toBe('canceled')
        expect(polar.calls('DELETE')[0]?.path).toBe(
            `/v1/customers/external/${OWNER}?anonymize=true`
        )
        expect(polar.customers.map((one) => one.external_id)).toEqual([
            'user_other',
        ])
    })

    test('user.deleted never ends what the customer pays for in another app', async () => {
        const t = setup()
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        const ours = polar.subscribe(OWNER, {
            plan: 'whale',
            interval: 'month',
        })
        const other = polar.subscribe(OWNER, otherAppProduct)

        expect(await deliver(t, userDeleted())).toMatchObject({ status: 200 })

        expect([ours.status, other.status]).toEqual(['canceled', 'active'])
        expect(polar.customers).toHaveLength(1)
        expect(log).toHaveBeenCalled()
    })

    test('user.deleted is retried while Polar is down, with the Plan already gone', async () => {
        const t = setup()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        await setPlan(t)
        polar.customer(OWNER)
        polar.down = true

        expect(await deliver(t, userDeleted())).toEqual({
            status: 500,
            body: { error: 'internal' },
        })
        expect(await planOf(t)).toBeNull()

        polar.down = false
        expect(await deliver(t, userDeleted())).toMatchObject({ status: 200 })
        expect(polar.customers).toEqual([])
    })

    test('a deletion Polar never confirmed is remembered, and the daily check finishes it', async () => {
        const t = setup()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        polar.customer(OWNER)
        polar.down = true
        await deliver(t, userDeleted())
        vi.advanceTimersByTime(DELETION_KEPT_MS + 1_000)
        await t.mutation(internal.clerk.pruneDeletedAccounts, {})

        polar.down = false
        await t.action(internal.polar.reconcileDaily, {})

        expect(polar.customers).toEqual([])
        expect(await planOf(t)).toBeNull()
        await t.mutation(internal.clerk.pruneDeletedAccounts, {})
        expect(
            await t.run((ctx) => ctx.db.query('deletedAccounts').collect())
        ).toEqual([])
    })

    test('user.deleted keeps a customer that another app made, and ends only the Plan', async () => {
        const t = setup()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        polar.customer(OWNER, 'owner@example.com', {})
        const paid = polar.subscribe(OWNER, {
            plan: 'whale',
            interval: 'month',
        })
        expect(await deliver(t, userDeleted())).toMatchObject({ status: 200 })
        expect(paid.status).toBe('canceled')
        expect(polar.customers).toHaveLength(1)
    })

    test('user.deleted asks Polar for nothing where no Plans are sold', async () => {
        const t = setup()
        vi.stubEnv('POLAR_ACCESS_TOKEN', '')
        expect(await deliver(t, userDeleted())).toMatchObject({ status: 200 })
        expect(polar.requests).toEqual([])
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
                    controllerId: HOME,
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
    ])('a Plan %s than the Account’s deletion does not bring it back', async (_, offset) => {
        const t = setup()
        await deliver(t, userDeleted())
        await setPlan(t, Date.now() + offset)
        expect(await planOf(t)).toBeNull()
    })

    test('forgets a deletion once Clerk’s retry window has passed', async () => {
        const t = setup()
        await deliver(t, userDeleted())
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

    test('ignores every other event, the old billing ones too', async () => {
        const t = setup()
        await setPlan(t)
        for (const type of [
            'user.created',
            'subscription.created',
            'subscription.updated',
            'subscription.pastDue',
            'subscriptionItem.ended',
        ]) {
            expect(
                await deliver(t, {
                    type,
                    timestamp: Date.now() + 1,
                    data: { payer: { user_id: OWNER }, items: [] },
                }),
                type
            ).toEqual({ status: 200, body: { ok: true } })
        }
        expect(await planOf(t)).toBe('whale')
        expect(polar.requests).toEqual([])
    })

    test('refuses a bad signature, a wrong secret and a stale timestamp', async () => {
        const t = setup()
        await setPlan(t)

        for (const options of [
            { signature: 'v1,AAAA' },
            { key: new Uint8Array(32).fill(6) },
            { timestamp: Math.floor(Date.now() / 1000) - 6 * 60 },
            { timestamp: Math.floor(Date.now() / 1000) + 6 * 60 },
        ]) {
            expect(await deliver(t, userDeleted(), options)).toEqual({
                status: 401,
                body: { error: 'bad_signature' },
            })
        }
        const unsigned = await t.fetch('/clerk/webhook', {
            method: 'POST',
            body: JSON.stringify(userDeleted()),
        })
        expect(unsigned.status).toBe(401)
        expect(await planOf(t)).toBe('whale')
    })

    test('refuses everything while no secret is configured', async () => {
        const t = setup()
        vi.stubEnv('CLERK_WEBHOOK_SECRET', '')
        expect(await deliver(t, userDeleted())).toEqual({
            status: 503,
            body: { error: 'not_configured' },
        })
    })

    test('refuses a signed body that is not an event', async () => {
        const t = setup()
        for (const event of [
            ['not', 'an', 'event'],
            { type: 'user.deleted', data: {} },
        ]) {
            expect(await deliver(t, event)).toEqual({
                status: 400,
                body: { error: 'malformed' },
            })
        }
    })
})
