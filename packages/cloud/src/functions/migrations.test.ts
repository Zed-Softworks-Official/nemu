// One-off data migrations. NEM-215: Controller IDs are derived from
// identity keys (ADR-0041), so every row keyed by an old random Controller
// ID is deleted. NEM-338: Controllers have no LAN address, hostname or
// certificate any more (ADR-0044), so every such field is cleared.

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
})

type TestConvex = ReturnType<typeof convexTest>

async function seed(t: TestConvex, controllerId: string) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: 'key',
            name: 'Home',
            registeredAt: 1,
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
        await ctx.db.insert('setupOffers', {
            controllerId,
            accountId: 'user_1',
            offer: 'offer',
            deleteAt: Date.now() + 60_000,
        })
        await ctx.db.insert('openClaimWindows', {
            controllerId,
            publicNetwork: '203.0.113.7',
            expiresAt: Date.now() + 60_000,
        })
    })
}

const TABLES = [
    'controllers',
    'spentControllerChallenges',
    'membershipRoutes',
    'invitations',
    'relayMessages',
    'setupOffers',
    'openClaimWindows',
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
})

const RETIRED_CONTROLLER_FIELDS = {
    lanIp: '192.168.1.20',
    lanHostname: 'nemu-25d5ba67a8c15121c405e90e7fdffe80.lan.nemu.sh',
    tlsCertPem: '-----BEGIN CERTIFICATE-----',
    tlsExpiresAt: 1_900_000_000_000,
    tlsCsrPem: '-----BEGIN CERTIFICATE REQUEST-----',
    tlsOrderStartedAt: 1_800_000_000_000,
    legacyTlsCertPem: '-----BEGIN CERTIFICATE----- legacy',
    tlsKeyPem: '-----BEGIN PRIVATE KEY-----',
}

describe('Clearing LAN certificate fields', () => {
    test('clears every LAN address, hostname, certificate and key, and keeps the Controller', async () => {
        const t = convexTest(schema, modules)
        await t.run(async (ctx) => {
            await ctx.db.insert('controllers', {
                controllerId: NEW_ID,
                publicKey: 'key',
                name: 'Home',
                registeredAt: 1,
                ...RETIRED_CONTROLLER_FIELDS,
            })
            await ctx.db.insert('controllers', {
                controllerId: 'nemu_fedcba9876543210fedcba9876543210',
                publicKey: 'other-key',
                name: 'Cabin',
                registeredAt: 2,
            })
        })

        const cleared = await t.mutation(
            internal.migrations.clearLanTlsFields,
            {}
        )
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect(cleared).toBe(1)
        const rows = await t.run((ctx) => ctx.db.query('controllers').collect())
        expect(rows.map(({ _id, _creationTime, ...row }) => row)).toEqual([
            {
                controllerId: NEW_ID,
                publicKey: 'key',
                name: 'Home',
                registeredAt: 1,
            },
            {
                controllerId: 'nemu_fedcba9876543210fedcba9876543210',
                publicKey: 'other-key',
                name: 'Cabin',
                registeredAt: 2,
            },
        ])
    })

    test('clears Controllers past the first batch, and a rerun clears none', async () => {
        const t = convexTest(schema, modules)
        await t.run(async (ctx) => {
            for (let i = 0; i < 150; i++) {
                await ctx.db.insert('controllers', {
                    controllerId: `nemu_${i.toString(16).padStart(32, '0')}`,
                    publicKey: 'key',
                    name: 'Home',
                    registeredAt: i,
                    lanIp: '192.168.1.20',
                })
            }
        })

        await t.mutation(internal.migrations.clearLanTlsFields, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        const left = await t.run(async (ctx) =>
            (await ctx.db.query('controllers').collect()).filter(
                (row) => row.lanIp !== undefined
            )
        )
        expect(left).toHaveLength(0)
        expect(
            await t.mutation(internal.migrations.clearLanTlsFields, {})
        ).toBe(0)
    })
})
