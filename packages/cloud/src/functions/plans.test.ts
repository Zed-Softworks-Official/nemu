import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { errorCode } from '../lib/errors'
import type { Plan } from '../lib/plans'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const home = (letter: string) => `nemu_${letter.repeat(32)}`
const A = home('a')
const B = home('b')
const C = home('c')
const D = home('d')
const OWNER = 'user_a_owner'
const CO_OWNER = 'user_b_owner'
const MEMBER = 'user_member'
const DAY = 24 * 60 * 60 * 1000
const START = new Date('2027-01-05T12:00:00Z').getTime()

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.stubEnv('PLANS_ENFORCE_HOMES', 'true')
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

async function addMembership(
    t: TestConvex,
    controllerId: string,
    accountId: string,
    role: 'owner' | 'member',
    identityEpoch = 1
) {
    await t.run(async (ctx) => {
        await ctx.db.insert('membershipRoutes', {
            controllerId,
            identityEpoch,
            membershipId: `${accountId}-${identityEpoch}`,
            accountId,
            state: 'active',
            role,
            sequence: 1,
            accessClientIds: [],
            signature: 'signature',
        })
    })
}

async function endMembership(
    t: TestConvex,
    controllerId: string,
    accountId: string
) {
    await t.run(async (ctx) => {
        for (const route of await ctx.db.query('membershipRoutes').collect()) {
            if (
                route.controllerId === controllerId &&
                route.accountId === accountId
            ) {
                await ctx.db.patch(route._id, { state: 'ended' })
            }
        }
    })
}

async function seedHome(
    t: TestConvex,
    controllerId: string,
    registeredAt: number,
    owners = [OWNER]
) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: `key-${controllerId}`,
            name: `Home ${controllerId.at(-1)}`,
            registeredAt,
        })
        await ctx.db.insert('cloudBackupHomes', { controllerId, optedIn: true })
    })
    for (const owner of owners) {
        await addMembership(t, controllerId, owner, 'owner')
    }
}

async function seedHomes(t: TestConvex) {
    await seedHome(t, D, START - 1 * DAY)
    await seedHome(t, C, START - 3 * DAY)
    await seedHome(t, B, START - 3 * DAY)
    await seedHome(t, A, START - 2 * DAY)
}

async function setPlan(t: TestConvex, accountId: string, plan: Plan) {
    await t.mutation(internal.plans.setAccountPlan, {
        accountId,
        plan,
        eventAt: Date.now(),
    })
}

const as = (t: TestConvex, accountId: string) =>
    t.withIdentity({ subject: accountId, issuer: 'https://clerk.nemu.test' })

const overview = async (t: TestConvex, accountId = OWNER) =>
    await as(t, accountId).query(api.plans.overview, {})

const homeView = async (t: TestConvex, controllerId: string, who = OWNER) =>
    await as(t, who).query(api.plans.home, { controllerId })

const covered = async (t: TestConvex, accountId = OWNER) =>
    (await overview(t, accountId)).homes
        .filter((row) => row.covered)
        .map((row) => row.controllerId)
        .sort()

const chosen = async (t: TestConvex) =>
    (await overview(t)).homes
        .filter((row) => row.chosen)
        .map((row) => row.controllerId)
        .sort()

async function choose(
    t: TestConvex,
    controllerIds: string[],
    accountId = OWNER
) {
    try {
        return await as(t, accountId).mutation(api.plans.chooseHomes, {
            controllerIds,
        })
    } catch (error) {
        const code = errorCode(error)
        if (code === null) throw error
        return code
    }
}

async function lapsed(t: TestConvex, controllerId: string) {
    return await t.run(async (ctx) => {
        const row = await ctx.db
            .query('cloudBackupHomes')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .unique()
        return row?.lapsedAt !== undefined
    })
}

async function upload(t: TestConvex, controllerId: string, identityEpoch = 1) {
    const response = await t
        .withIdentity({
            subject: controllerId,
            issuer: CONTROLLER_JWT_ISSUER,
            identityEpoch,
        })
        .fetch('/backups/upload-url', { method: 'POST' })
    return response.status
}

async function addBackup(t: TestConvex, controllerId: string, bytes: number) {
    await t.run(async (ctx) => {
        await ctx.db.insert('cloudBackups', {
            controllerId,
            createdAt: Date.now(),
            bytes,
            platformVersion: '2027.1.0',
            keyGeneration: 1,
            storageId: await ctx.storage.store(new Blob(['abc'])),
        })
    })
}

describe('Covered Homes', () => {
    test('one Home is covered without choosing it', async () => {
        const t = setup()
        await seedHome(t, A, START)
        expect(await covered(t)).toEqual([])

        await setPlan(t, OWNER, 'supporter')

        expect(await covered(t)).toEqual([A])
        expect(await homeView(t, A)).toMatchObject({
            plan: 'supporter',
            source: 'plan',
            paidByYou: true,
        })
    })

    test('Homes chosen for an upgrade are the ones the new Plan covers', async () => {
        const t = setup()
        for (const [index, home] of [A, B, C, D].entries()) {
            await seedHome(t, home, START + index)
        }
        await setPlan(t, OWNER, 'supporter')
        await as(t, OWNER).mutation(api.plans.chooseHomes, {
            controllerIds: [B, C, D],
            changingTo: 'whale',
        })
        expect(await covered(t)).toEqual([B])

        await setPlan(t, OWNER, 'whale')

        expect(await covered(t)).toEqual([B, C, D])
    })

    test('until the Owner chooses, the Homes registered first are covered, then the lowest Controller ID', async () => {
        const t = setup()
        await seedHomes(t)

        await setPlan(t, OWNER, 'supporter')
        expect(await covered(t)).toEqual([B])
        await setPlan(t, OWNER, 'whale')
        expect(await covered(t)).toEqual([A, B, C])
        await setPlan(t, OWNER, 'community')
        expect(await covered(t)).toEqual([])
    })

    test('covers every owned Home while the limit is not enforced', async () => {
        const t = setup()
        vi.stubEnv('PLANS_ENFORCE_HOMES', '')
        await seedHomes(t)
        await setPlan(t, OWNER, 'supporter')

        expect(await covered(t)).toEqual([A, B, C, D])
        expect(await choose(t, [D])).toBeNull()
        expect(await covered(t)).toEqual([A, B, C, D])
        for (const id of [A, B, C, D]) expect(await upload(t, id)).toBe(200)

        vi.stubEnv('PLANS_ENFORCE_HOMES', 'true')
        expect(await covered(t)).toEqual([D])
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await lapsed(t, A)).toBe(true)
        expect(await lapsed(t, D)).toBe(false)

        vi.stubEnv('PLANS_ENFORCE_HOMES', '')
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await lapsed(t, A)).toBe(false)
    })

    test('the Owner’s choice replaces the automatic one and the one before', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'whale')

        expect(await choose(t, [D, A, C, D])).toBeNull()
        expect(await covered(t)).toEqual([A, C, D])
        expect(await choose(t, [A, D])).toBeNull()
        expect(await chosen(t)).toEqual([A, D])

        expect(await choose(t, [])).toBeNull()
        expect(await chosen(t)).toEqual([])
        expect(await covered(t)).toEqual([A, B, C])
    })

    test('slots the Owner left empty go to the Homes registered first', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'whale')

        await choose(t, [D])

        expect(await covered(t)).toEqual([B, C, D])
        expect(await chosen(t)).toEqual([D])
    })

    test('an upgrade covers the Homes the smaller Plan had no slot for', async () => {
        const t = setup()
        await seedHome(t, A, START - 3 * DAY)
        await seedHome(t, B, START - 2 * DAY)
        await seedHome(t, C, START - DAY)
        await setPlan(t, OWNER, 'supporter')
        await choose(t, [C])
        expect(await covered(t)).toEqual([C])
        expect(await upload(t, A)).toBe(403)
        expect(await lapsed(t, A)).toBe(true)

        await setPlan(t, OWNER, 'whale')

        expect(await covered(t)).toEqual([A, B, C])
        expect(await chosen(t)).toEqual([C])
        expect(await lapsed(t, A)).toBe(false)
        expect(await upload(t, A)).toBe(200)
    })

    test('the next Home takes the slot of a chosen Home the Owner leaves', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'whale')
        await choose(t, [D, A, C])
        expect(await covered(t)).toEqual([A, C, D])

        await endMembership(t, A, OWNER)

        expect(await covered(t)).toEqual([B, C, D])
        expect(await upload(t, B)).toBe(200)
    })

    test('refuses more Homes than the Plan covers', async () => {
        const t = setup()
        await seedHomes(t)
        expect(await choose(t, [A])).toBe('too_many_homes')

        await setPlan(t, OWNER, 'supporter')
        await choose(t, [D])
        expect(await choose(t, [A, B])).toBe('too_many_homes')
        expect(await covered(t)).toEqual([D])

        await setPlan(t, OWNER, 'whale')
        expect(await choose(t, [A, B, C, D])).toBe('too_many_homes')
        expect(await choose(t, [A, B, C])).toBeNull()
    })

    test('refuses a Home the caller does not own, and keeps the choice before it', async () => {
        const t = setup()
        await seedHome(t, A, START)
        await seedHome(t, B, START, [CO_OWNER])
        await seedHome(t, C, START)
        await addMembership(t, B, OWNER, 'member')
        await endMembership(t, C, OWNER)
        await setPlan(t, OWNER, 'whale')
        await choose(t, [A])

        for (const id of [B, C, D, 'not-a-home']) {
            expect(await choose(t, [A, id]), id).toBe('forbidden')
        }
        expect(await chosen(t)).toEqual([A])
        expect(await covered(t)).toEqual([A])
        await expect(
            t.mutation(api.plans.chooseHomes, { controllerIds: [A] })
        ).rejects.toThrow('Not authenticated')
    })

    test('choices made at the same time never cover more than the Plan allows', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'whale')

        const results = await Promise.all([
            choose(t, [A, B, C]),
            choose(t, [D]),
            choose(t, [B, C, D]),
            choose(t, [A, D]),
        ])

        expect(results).toEqual([null, null, null, null])
        const rows = await t.run(
            async (ctx) => await ctx.db.query('hostedHomes').collect()
        )
        const held = rows.map((row) => row.controllerId).sort()
        expect([[A, B, C], [D], [B, C, D], [A, D]]).toContainEqual(held)
        expect(await covered(t)).toHaveLength(3)
        expect(await covered(t)).toEqual(expect.arrayContaining(held))
    })

    test('a downgrade keeps the Home chosen first, and an upgrade brings the rest back', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'whale')
        await choose(t, [D, A, B])

        await setPlan(t, OWNER, 'supporter')
        expect(await covered(t)).toEqual([D])
        expect(await lapsed(t, A)).toBe(true)
        expect(await lapsed(t, D)).toBe(false)

        await setPlan(t, OWNER, 'whale')
        expect(await covered(t)).toEqual([A, B, D])
        expect(await lapsed(t, A)).toBe(false)
    })

    test('a canceled Plan covers its Homes until the paid period ends', async () => {
        const t = setup()
        await seedHome(t, A, START)
        const endsAt = START + 10 * DAY
        await t.mutation(internal.plans.setAccountPlan, {
            accountId: OWNER,
            plan: 'supporter',
            endsAt,
            subscription: {
                interval: 'month',
                status: 'active',
                periodEnd: endsAt,
            },
            eventAt: START,
        })
        expect((await overview(t)).subscription).toEqual({
            interval: 'month',
            status: 'active',
            periodEnd: endsAt,
            ending: true,
            next: null,
        })

        vi.setSystemTime(endsAt - 1)
        expect(await covered(t)).toEqual([A])
        vi.setSystemTime(endsAt)
        expect(await covered(t)).toEqual([])
        expect(await overview(t)).toMatchObject({
            plan: 'community',
            subscription: null,
        })
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await lapsed(t, A)).toBe(true)
    })

    test('a Plan that ends starts the grace then, and one that follows it doesn’t', async () => {
        const t = setup()
        await seedHome(t, A, START)
        await seedHome(t, B, START, [CO_OWNER])
        const endsAt = START + 10 * DAY
        const ending = {
            plan: 'whale' as const,
            endsAt,
            subscription: {
                interval: 'month' as const,
                status: 'active' as const,
                periodEnd: endsAt,
            },
            eventAt: START,
        }
        await t.mutation(internal.plans.setAccountPlan, {
            accountId: OWNER,
            ...ending,
        })
        await t.mutation(internal.plans.setAccountPlan, {
            accountId: CO_OWNER,
            ...ending,
            next: { plan: 'supporter', interval: 'month' },
        })

        await t.finishAllScheduledFunctions(() =>
            vi.advanceTimersByTime(11 * DAY)
        )

        expect(await lapsed(t, A)).toBe(true)
        expect(await lapsed(t, B)).toBe(false)
        expect(await covered(t, CO_OWNER)).toEqual([B])
    })

    test('hearing about the same end again schedules nothing more', async () => {
        const t = setup()
        for (const later of [0, 1, 2]) {
            await t.mutation(internal.plans.setAccountPlan, {
                accountId: OWNER,
                plan: 'supporter',
                endsAt: START + 10 * DAY,
                eventAt: START + later,
            })
        }
        const scheduled = await t.run(
            async (ctx) =>
                await ctx.db.system.query('_scheduled_functions').collect()
        )
        expect(scheduled).toHaveLength(1)
    })

    test('switching Homes starts the grace of the one left behind and keeps its Cloud backups', async () => {
        const t = setup()
        await seedHome(t, A, START - DAY)
        await seedHome(t, B, START)
        await setPlan(t, OWNER, 'supporter')
        await choose(t, [A])
        await addBackup(t, A, 100)

        await choose(t, [B])

        expect(await lapsed(t, A)).toBe(true)
        expect(await upload(t, A)).toBe(403)
        expect(await upload(t, B)).toBe(200)
        expect((await homeView(t, A)).backup?.usedBytes).toBe(100)

        vi.advanceTimersByTime(29 * DAY)
        await t.mutation(internal.cloudBackups.sweep, {})
        expect((await homeView(t, A)).backup?.usedBytes).toBe(100)
        vi.advanceTimersByTime(2 * DAY)
        await t.mutation(internal.cloudBackups.sweep, {})
        expect((await homeView(t, A)).backup?.usedBytes).toBe(0)
    })

    test('switching away starts no grace while another Owner still covers the Home', async () => {
        const t = setup()
        await seedHome(t, A, START - DAY, [OWNER, CO_OWNER])
        await seedHome(t, B, START)
        await setPlan(t, OWNER, 'supporter')
        await setPlan(t, CO_OWNER, 'supporter')
        await choose(t, [A])

        await choose(t, [B])

        expect(await lapsed(t, A)).toBe(false)
        expect(await homeView(t, A)).toMatchObject({
            source: 'plan',
            paidByYou: false,
        })
        expect((await homeView(t, A, CO_OWNER)).paidByYou).toBe(true)
    })

    test('of two paying Owners the better Plan counts, then the lowest Account ID, and it uses a slot of each', async () => {
        const t = setup()
        await seedHome(t, A, START - DAY, [CO_OWNER, OWNER])
        await seedHome(t, B, START)
        await addBackup(t, A, 100)
        await setPlan(t, OWNER, 'supporter')
        await setPlan(t, CO_OWNER, 'supporter')

        expect((await homeView(t, A)).paidByYou).toBe(true)
        expect(await covered(t)).toEqual([A])
        expect(await covered(t, CO_OWNER)).toEqual([A])
        expect((await overview(t)).usedBytes).toBe(100)
        expect((await overview(t, CO_OWNER)).usedBytes).toBe(0)

        await setPlan(t, CO_OWNER, 'whale')
        expect(await homeView(t, A)).toMatchObject({
            plan: 'whale',
            paidByYou: false,
        })
        expect((await overview(t)).usedBytes).toBe(0)
        expect((await overview(t, CO_OWNER)).usedBytes).toBe(100)
    })

    test('a better Plan that does not cover the Home does not count', async () => {
        const t = setup()
        await seedHome(t, A, START, [OWNER, CO_OWNER])
        for (const id of [B, C, D]) await seedHome(t, id, START, [CO_OWNER])
        await setPlan(t, OWNER, 'supporter')
        await setPlan(t, CO_OWNER, 'whale')
        await choose(t, [B, C, D], CO_OWNER)

        expect(await homeView(t, A)).toMatchObject({
            plan: 'supporter',
            paidByYou: true,
        })
    })

    test('a Member’s Plan covers nothing, and a Member shares the Owner’s', async () => {
        const t = setup()
        await seedHome(t, A, START)
        await addMembership(t, A, MEMBER, 'member')
        await setPlan(t, MEMBER, 'whale')

        expect((await homeView(t, A, MEMBER)).plan).toBe('community')
        expect((await overview(t, MEMBER)).homes).toEqual([])
        expect(await upload(t, A)).toBe(403)

        await setPlan(t, OWNER, 'supporter')
        expect((await homeView(t, A, MEMBER)).plan).toBe('supporter')
    })

    test('a Home the Owner leaves, or that is deleted, frees its slot', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'supporter')
        await choose(t, [D])

        await endMembership(t, D, OWNER)
        expect(await covered(t)).toEqual([B])
        expect(await upload(t, B)).toBe(200)

        await choose(t, [A])
        const response = await t
            .withIdentity({ subject: A, issuer: CONTROLLER_JWT_ISSUER })
            .fetch('/controllers/deregister', { method: 'POST' })
        expect(response.status).toBe(200)
        expect(await covered(t)).toEqual([B])
        expect(
            await t.run(
                async (ctx) => await ctx.db.query('hostedHomes').collect()
            )
        ).toEqual([])
    })

    test('a chosen Home stays chosen after a restore moves it to a new identity epoch', async () => {
        const t = setup()
        await seedHomes(t)
        await setPlan(t, OWNER, 'supporter')
        await choose(t, [D])

        await addMembership(t, D, OWNER, 'owner', 2)

        expect(await covered(t)).toEqual([D])
        expect(await upload(t, D, 2)).toBe(200)
    })
})

describe('plans.overview', () => {
    test('starts empty, with every switch off', async () => {
        const t = setup()
        expect(await overview(t)).toEqual({
            plan: 'community',
            billingEnabled: false,
            trialsEnabled: false,
            homeLimit: 0,
            subscription: null,
            usedBytes: 0,
            allowedBytes: 0,
            homes: [],
        })
        await expect(t.query(api.plans.overview, {})).rejects.toThrow(
            'Not authenticated'
        )
    })

    test('adds up the Cloud backups of the Homes the Account pays for', async () => {
        const t = setup()
        vi.stubEnv('PLANS_BILLING', 'true')
        vi.stubEnv('PLANS_TRIALS', 'true')
        await seedHome(t, A, START - DAY)
        await seedHome(t, B, START)
        await seedHome(t, C, START, [CO_OWNER])
        await addBackup(t, A, 100)
        await addBackup(t, A, 20)
        await addBackup(t, B, 3)
        await addBackup(t, C, 1_000)
        await setPlan(t, OWNER, 'whale')

        expect(await overview(t)).toMatchObject({
            plan: 'whale',
            billingEnabled: true,
            trialsEnabled: true,
            homeLimit: 3,
            usedBytes: 123,
            allowedBytes: 9_000_000_000,
        })
        await choose(t, [B])
        await setPlan(t, OWNER, 'supporter')
        expect((await overview(t)).usedBytes).toBe(3)
    })
})

describe('plans.home', () => {
    test('tells an Owner about Cloud backups and a Member nothing about who pays', async () => {
        const t = setup()
        await seedHome(t, A, START)
        await addMembership(t, A, MEMBER, 'member')
        await setPlan(t, OWNER, 'whale')
        await addBackup(t, A, 100)

        const shared = {
            plan: 'whale',
            source: 'plan',
            relayAllowed: true,
            trial: { state: 'available', endsAt: null },
        }
        expect(await homeView(t, A)).toEqual({
            ...shared,
            role: 'owner',
            paidByYou: true,
            backup: {
                retention: 30,
                usedBytes: 100,
                allowedBytes: 3_000_000_000,
            },
        })
        expect(await homeView(t, A, MEMBER)).toEqual({
            ...shared,
            role: 'member',
            paidByYou: false,
            backup: null,
        })
    })

    test('is only for active Members of the Home', async () => {
        const t = setup()
        await seedHome(t, A, START, [OWNER, CO_OWNER])
        await endMembership(t, A, CO_OWNER)

        for (const [who, controllerId] of [
            ['user_stranger', A],
            [CO_OWNER, A],
            [OWNER, B],
        ] as const) {
            const error = await homeView(t, controllerId, who).catch(
                (caught) => caught
            )
            expect(errorCode(error), who).toBe('forbidden')
        }
        await expect(
            t.query(api.plans.home, { controllerId: A })
        ).rejects.toThrow('Not authenticated')
    })

    test('follows the Trial from available to used, with no payer', async () => {
        const t = setup()
        vi.stubEnv('PLANS_TRIALS', 'true')
        await seedHome(t, A, START)
        await addBackup(t, A, 100)
        expect((await homeView(t, A)).trial).toEqual({
            state: 'available',
            endsAt: null,
        })

        const { endsAt } = await as(t, OWNER).action(api.plans.startTrial, {
            controllerId: A,
        })

        expect(await homeView(t, A)).toMatchObject({
            plan: 'supporter',
            source: 'trial',
            paidByYou: false,
            trial: { state: 'active', endsAt },
            backup: { usedBytes: 100, allowedBytes: 1_000_000_000 },
        })
        expect(await overview(t)).toMatchObject({
            plan: 'community',
            usedBytes: 0,
            homes: [{ controllerId: A, covered: false }],
        })

        vi.setSystemTime(endsAt)
        expect(await homeView(t, A)).toMatchObject({
            plan: 'community',
            source: null,
            trial: { state: 'used', endsAt },
        })
    })

    test('allows the Relay to an uncovered Home only while its rule is off', async () => {
        const t = setup()
        await seedHome(t, A, START)
        expect((await homeView(t, A)).relayAllowed).toBe(true)

        vi.stubEnv('PLANS_ENFORCE_RELAY', 'true')
        expect((await homeView(t, A)).relayAllowed).toBe(false)
        await setPlan(t, OWNER, 'supporter')
        expect((await homeView(t, A)).relayAllowed).toBe(true)
    })
})
