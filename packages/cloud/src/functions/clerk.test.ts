import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { internal } from './_generated/api'
import { DELETION_KEPT_MS } from './clerk'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef'
const OWNER = 'user_owner'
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

function subscription(
    type: string,
    items: Array<{ status: string; slug: string }>,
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
            items: items.map(({ status, slug }) => ({
                status,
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

async function planOf(t: TestConvex, accountId = OWNER) {
    return await t.run(async (ctx) => {
        const row = await ctx.db
            .query('accountPlans')
            .withIndex('by_account', (q) => q.eq('accountId', accountId))
            .unique()
        return row?.plan ?? null
    })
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

    test('a Plan event older than the Account’s deletion does not bring its Plan back', async () => {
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
                    deletedAt - 60_000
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
        const optIn = await t
            .withIdentity({ subject: HOME, issuer: CONTROLLER_JWT_ISSUER })
            .fetch('/backups/opt-in', {
                method: 'POST',
                body: JSON.stringify({ on: true }),
            })
        expect(optIn.status).toBe(200)

        await deliver(
            t,
            subscription('subscription.updated', [
                { status: 'ended', slug: 'supporter' },
            ])
        )

        const home = await t.run(async (ctx) =>
            ctx.db.query('cloudBackupHomes').first()
        )
        expect(home?.lapsedAt).toBeGreaterThanOrEqual(Date.now())
        expect(home?.lapsedAt).toBeLessThan(Date.now() + 1_000)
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
