// NEM-215: Controller IDs are derived from identity keys (ADR-0041). The
// one-off migration deletes every row and LAN DNS record keyed by an old
// random Controller ID and leaves derived IDs alone.

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const OLD_ID = 'nemu_0123456789abcdef'
const NEW_ID = 'nemu_25d5ba67a8c15121c405e90e7fdffe80'

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
})

type TestConvex = ReturnType<typeof convexTest>

async function seed(t: TestConvex, controllerId: string) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: 'key',
            name: 'Home',
            registeredAt: 1,
            lanIp: '192.168.1.20',
            lanHostname: `${controllerId.replace('_', '-')}.lan.nemu.sh`,
        })
        await ctx.db.insert('spentControllerChallenges', {
            controllerId,
            nonce: `nonce-${controllerId}`,
            expiresAt: Date.now() + 60_000,
        })
        await ctx.db.insert('membershipRoutes', {
            controllerId,
            identityEpoch: 1,
            membershipId: 'mem_1',
            accountId: 'user_1',
            state: 'active',
            sequence: 1,
            accessClientIds: [],
            signature: 'sig',
        })
        await ctx.db.insert('invitations', {
            controllerId,
            identityEpoch: 1,
            invitationId: 'inv_1',
            email: 'a@example.com',
            state: 'pending',
            sequence: 1,
            signature: 'sig',
        })
        await ctx.db.insert('relayMessages', {
            kind: 'request',
            controllerId,
            identityEpoch: 1,
            accessClientId: 'ac_1',
            requestId: 'req_1',
            ciphertext: 'ct',
            signature: 'sig',
            deleteAt: Date.now() + 60_000,
        })
    })
}

const TABLES = [
    'controllers',
    'spentControllerChallenges',
    'membershipRoutes',
    'invitations',
    'relayMessages',
] as const

async function controllerIdsIn(t: TestConvex) {
    return await t.run(async (ctx) => {
        const ids: Record<string, string[]> = {}
        for (const table of TABLES) {
            const rows = await ctx.db.query(table).collect()
            ids[table] = rows.map((row) => row.controllerId)
        }
        return ids
    })
}

function stubVercel(
    records: { id: string; name: string; type: string }[],
    vercel: { failing: boolean } = { failing: false }
) {
    vi.stubEnv('VERCEL_TOKEN', 'token')
    const deleted: string[] = []
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (vercel.failing) return new Response(null, { status: 500 })
            if (init?.method === 'DELETE') {
                deleted.push(
                    decodeURIComponent(url.split('/records/')[1] ?? '')
                )
                return new Response(null, { status: 200 })
            }
            return Response.json({
                records: records.map((r) => ({ ...r, value: 'x' })),
            })
        })
    )
    return deleted
}

function stubPagedVercel(
    pages: { id: string; name: string; type: string }[][]
) {
    vi.stubEnv('VERCEL_TOKEN', 'token')
    const deleted: string[] = []
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (init?.method === 'DELETE') {
                deleted.push(
                    decodeURIComponent(url.split('/records/')[1] ?? '')
                )
                return new Response(null, { status: 200 })
            }
            const until = new URL(url).searchParams.get('until')
            const index = until === null ? 0 : Number(until)
            const next = index + 1 < pages.length ? index + 1 : null
            return Response.json({
                records: (pages[index] ?? []).map((r) => ({
                    ...r,
                    value: 'x',
                })),
                pagination: {
                    count: pages[index]?.length ?? 0,
                    next,
                    prev: null,
                },
            })
        })
    )
    return deleted
}

describe('Deleting old-format Controller IDs', () => {
    test('deletes every row keyed by an old random ID and keeps derived ones', async () => {
        const t = convexTest(schema, modules)
        await seed(t, OLD_ID)
        await seed(t, NEW_ID)

        await t.mutation(internal.migrations.deleteOldFormatControllerIds, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect(await controllerIdsIn(t)).toEqual(
            Object.fromEntries(TABLES.map((table) => [table, [NEW_ID]]))
        )
    })

    test("deletes an old Controller's LAN A record and ACME challenge records", async () => {
        const deleted = stubVercel([
            { id: 'old-a', name: 'nemu-0123456789abcdef.lan', type: 'A' },
            {
                id: 'old-acme',
                name: '_acme-challenge.nemu-0123456789abcdef.lan',
                type: 'TXT',
            },
            {
                id: 'new-a',
                name: 'nemu-25d5ba67a8c15121c405e90e7fdffe80.lan',
                type: 'A',
            },
        ])
        const t = convexTest(schema, modules)
        await seed(t, OLD_ID)
        await seed(t, NEW_ID)

        await t.mutation(internal.migrations.deleteOldFormatControllerIds, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect(deleted.sort()).toEqual(['old-a', 'old-acme'])
    })

    test("deletes an old Controller's records found on a later page of the zone", async () => {
        const deleted = stubPagedVercel([
            [
                {
                    id: 'new-a',
                    name: 'nemu-25d5ba67a8c15121c405e90e7fdffe80.lan',
                    type: 'A',
                },
            ],
            [
                { id: 'old-a', name: 'nemu-0123456789abcdef.lan', type: 'A' },
                {
                    id: 'old-acme',
                    name: '_acme-challenge.nemu-0123456789abcdef.lan',
                    type: 'TXT',
                },
            ],
        ])
        const t = convexTest(schema, modules)
        await seed(t, OLD_ID)

        await t.mutation(internal.migrations.deleteOldFormatControllerIds, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect(deleted.sort()).toEqual(['old-a', 'old-acme'])
    })

    test('stops listing and keeps the old Controller when Vercel repeats a page cursor', async () => {
        vi.stubEnv('VERCEL_TOKEN', 'token')
        let listCalls = 0
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init?: RequestInit) => {
                if (init?.method === 'DELETE') {
                    return new Response(null, { status: 200 })
                }
                listCalls += 1
                if (listCalls > 10) throw new Error('listing never ended')
                return Response.json({
                    records: [],
                    pagination: { count: 0, next: 1, prev: null },
                })
            })
        )
        const t = convexTest(schema, modules)
        await seed(t, OLD_ID)

        await t.mutation(internal.migrations.deleteOldFormatControllerIds, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect(listCalls).toBe(2)
        expect((await controllerIdsIn(t)).controllers).toEqual([OLD_ID])
    })

    test('keeps an old Controller until its DNS records are gone, so a rerun retries them', async () => {
        const vercel = { failing: true }
        const deleted = stubVercel(
            [{ id: 'old-a', name: 'nemu-0123456789abcdef.lan', type: 'A' }],
            vercel
        )
        const t = convexTest(schema, modules)
        await seed(t, OLD_ID)

        await t.mutation(internal.migrations.deleteOldFormatControllerIds, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect((await controllerIdsIn(t)).controllers).toEqual([OLD_ID])

        vercel.failing = false
        await t.mutation(internal.migrations.deleteOldFormatControllerIds, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect((await controllerIdsIn(t)).controllers).toEqual([])
        expect(deleted).toEqual(['old-a'])
    })
})
