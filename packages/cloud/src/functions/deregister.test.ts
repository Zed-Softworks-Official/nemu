import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { addUsage } from '../lib/usage'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const LEAVING = 'nemu_0123456789abcdef'
const STAYING = 'nemu_fedcba9876543210'
const DEVICE_ID = 'zigbee-0x00124b0012345678'

type TableName = keyof typeof schema.tables
const TABLES = (Object.keys(schema.tables) as TableName[]).filter(
    (table) =>
        table !== 'accountPlans' &&
        table !== 'deletedAccounts' &&
        table !== 'cloudBackupGrants' &&
        table !== 'trials' &&
        table !== 'usageMonths'
)
const DELETED_TABLES = TABLES.filter(
    (table) => table !== 'spentControllerChallenges'
)

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

async function seed(t: TestConvex, controllerId: string) {
    const later = Date.now() + 60_000
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: `key-${controllerId}`,
            name: 'Home',
            registeredAt: Date.now(),
        })
        await ctx.db.insert('spentControllerChallenges', {
            controllerId,
            nonce: `nonce-${controllerId}`,
            expiresAt: later,
        })
        for (const membershipId of ['membership-1', 'membership-2']) {
            await ctx.db.insert('membershipRoutes', {
                controllerId,
                identityEpoch: 1,
                membershipId,
                accountId: 'user_2abc',
                state: 'active',
                sequence: 1,
                accessClientIds: ['access-client-1'],
                signature: 'signature',
            })
        }
        await ctx.db.insert('invitations', {
            controllerId,
            identityEpoch: 1,
            invitationId: 'invitation-1',
            email: 'guest@example.com',
            state: 'pending',
            sequence: 1,
            signature: 'signature',
        })
        for (const kind of ['request', 'response', 'push'] as const) {
            await ctx.db.insert('relayMessages', {
                kind,
                controllerId,
                identityEpoch: 1,
                accessClientId: 'access-client-1',
                requestId: `req-${kind}`,
                ciphertext: DEVICE_ID,
                signature: 'signature',
                deleteAt: later,
            })
        }
        await ctx.db.insert('setupOffers', {
            controllerId,
            accountId: 'user_2abc',
            offer: 'offer',
            deleteAt: later,
        })
        await ctx.db.insert('openClaimWindows', {
            controllerId,
            publicNetwork: '203.0.113.7',
            expiresAt: later,
        })
        await ctx.db.insert('cloudBackupHomes', { controllerId, optedIn: true })
        await ctx.db.insert('homeUsage', {
            controllerId,
            month: '2027-01',
            coverage: 'paid',
            ...addUsage(null, { homeDays: 1 }),
        })
        await ctx.db.insert('hostedHomes', {
            accountId: 'user_2abc',
            controllerId,
            rank: 0,
        })
        await ctx.db.insert('healthPushTokens', {
            accountId: 'user_2abc',
            controllerId,
            accessClientId: 'access-client-1',
            expoPushToken: `ExponentPushToken[${controllerId}]`,
        })
        const backupId = await ctx.db.insert('cloudBackups', {
            controllerId,
            createdAt: Date.now(),
            bytes: 3,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
            storageId: await ctx.storage.store(new Blob(['abc'])),
        })
        await ctx.db.insert('cloudBackupGrants', {
            tokenHash: `hash-${controllerId}`,
            backupId,
            expiresAt: later,
        })
    })
}

async function grantsAndFiles(t: TestConvex) {
    return await t.run(async (ctx) => ({
        grants: (await ctx.db.query('cloudBackupGrants').collect()).length,
        files: (await ctx.db.system.query('_storage').collect()).length,
    }))
}

async function rowsFor(t: TestConvex, controllerId: string) {
    return await t.run(async (ctx) => {
        const counts: Partial<Record<TableName, number>> = {}
        for (const table of TABLES) {
            const rows = await ctx.db.query(table).collect()
            counts[table] = rows.filter(
                (row) => row.controllerId === controllerId
            ).length
        }
        return counts
    })
}

async function deregister(
    t: TestConvex,
    identity: { subject: string; issuer: string } | null
) {
    const caller = identity === null ? t : t.withIdentity(identity)
    const response = await caller.fetch('/controllers/deregister', {
        method: 'POST',
    })
    return { status: response.status, body: await response.json() }
}

const asController = (controllerId: string) => ({
    subject: controllerId,
    issuer: CONTROLLER_JWT_ISSUER,
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('Deregistering a Controller', () => {
    test('deletes its rows in every table and no other Controller’s', async () => {
        const t = setup()
        await seed(t, LEAVING)
        await seed(t, STAYING)
        const staying = await rowsFor(t, STAYING)
        for (const table of TABLES) {
            expect(staying[table], `seeded ${table}`).toBeGreaterThan(0)
        }

        const result = await deregister(t, asController(LEAVING))

        expect(result).toEqual({ status: 200, body: { ok: true } })
        const left = await rowsFor(t, LEAVING)
        for (const table of DELETED_TABLES) {
            expect(left[table], table).toBe(0)
        }
        expect(left.spentControllerChallenges).toBe(1)
        expect(await rowsFor(t, STAYING)).toEqual(staying)
        expect(await grantsAndFiles(t)).toEqual({ grants: 1, files: 1 })
    })

    test('deletes more rows than one batch holds', async () => {
        const t = setup()
        await seed(t, LEAVING)
        await t.run(async (ctx) => {
            for (let i = 0; i < 1_200; i++) {
                await ctx.db.insert('relayMessages', {
                    kind: 'request',
                    controllerId: LEAVING,
                    identityEpoch: 1,
                    accessClientId: 'access-client-1',
                    requestId: `req-batch-${i}`,
                    ciphertext: 'ciphertext',
                    signature: 'signature',
                    deleteAt: Date.now() + 60_000,
                })
            }
        })

        const result = await deregister(t, asController(LEAVING))

        expect(result.status).toBe(200)
        const left = await rowsFor(t, LEAVING)
        for (const table of DELETED_TABLES) {
            expect(left[table], table).toBe(0)
        }
    })

    test('succeeds and changes nothing for an unknown or removed Controller', async () => {
        const t = setup()
        await seed(t, STAYING)
        const before = await rowsFor(t, STAYING)

        expect(await deregister(t, asController(LEAVING))).toEqual({
            status: 200,
            body: { ok: true },
        })
        expect(await deregister(t, asController(LEAVING))).toEqual({
            status: 200,
            body: { ok: true },
        })
        expect(await rowsFor(t, STAYING)).toEqual(before)
    })

    test('is refused without a Controller session', async () => {
        const t = setup()
        await seed(t, LEAVING)
        const before = await rowsFor(t, LEAVING)

        for (const identity of [
            null,
            { subject: LEAVING, issuer: 'https://clerk.nemu.test' },
        ]) {
            expect(await deregister(t, identity)).toEqual({
                status: 401,
                body: { error: 'unauthorized' },
            })
        }
        expect(await rowsFor(t, LEAVING)).toEqual(before)
    })

    test('logs nothing about the Controller or its contents', async () => {
        const t = setup()
        await seed(t, LEAVING)
        const logged: unknown[][] = []
        for (const level of [
            'log',
            'info',
            'warn',
            'error',
            'debug',
        ] as const) {
            vi.spyOn(console, level).mockImplementation((...args) => {
                logged.push(args)
            })
        }

        await deregister(t, asController(LEAVING))

        const text = JSON.stringify(logged)
        for (const value of [LEAVING, DEVICE_ID, 'membership-1', 'guest@']) {
            expect(text.includes(value), value).toBe(false)
        }
    })
})
