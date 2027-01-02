import rateLimiter from '@convex-dev/rate-limiter/test'
import { PLAN_CATALOG } from '@nemu/protocol/plans'
import {
    ed25519PublicKey,
    ed25519Signer,
    signMembershipProjection,
} from '@nemu/protocol/relay-crypto'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { replacedBy } from '../lib/cloudBackups'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import type { Plan } from '../lib/plans'
import { api, internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef'
const OTHER_HOME = 'nemu_fedcba9876543210'
const NEW_HARDWARE = 'nemu_aaaaaaaaaaaaaaaa'
const OWNER = 'user_owner'
const CO_OWNER = 'user_co_owner'
const MEMBER = 'user_member'
const STRANGER = 'user_stranger'
const SITE_URL = 'https://nemu-test.convex.site'
const DAY = 24 * 60 * 60 * 1000

type Route = {
    accountId: string
    role?: 'owner' | 'member'
    epoch?: number
    state?: 'active' | 'ended'
}

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
    vi.stubEnv('CONVEX_SITE_URL', SITE_URL)
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

async function seedHome(
    t: TestConvex,
    routes: Route[] = [{ accountId: OWNER, role: 'owner' }],
    controllerId = HOME
) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: `key-${controllerId}`,
            name: `Home ${controllerId.slice(-4)}`,
            registeredAt: Date.now(),
        })
        let n = 0
        for (const route of routes) {
            n += 1
            await ctx.db.insert('membershipRoutes', {
                controllerId,
                identityEpoch: route.epoch ?? 1,
                membershipId: `membership-${n}`,
                accountId: route.accountId,
                state: route.state ?? 'active',
                ...(route.role ? { role: route.role } : {}),
                sequence: 1,
                accessClientIds: [`access-client-${n}`],
                signature: 'signature',
            })
        }
    })
}

async function setPlan(t: TestConvex, accountId: string, plan: Plan) {
    await t.mutation(internal.plans.setAccountPlan, {
        accountId,
        plan,
        eventAt: Date.now(),
    })
}

const asController = (t: TestConvex, controllerId: string, identityEpoch = 1) =>
    t.withIdentity({
        subject: controllerId,
        issuer: CONTROLLER_JWT_ISSUER,
        identityEpoch,
    })

const asAccount = (t: TestConvex, accountId: string) =>
    t.withIdentity({ subject: accountId, issuer: 'https://clerk.nemu.test' })

async function post(
    t: TestConvex,
    path: string,
    body: unknown = {},
    controllerId: string | null = HOME,
    identityEpoch = 1
) {
    const caller =
        controllerId === null ? t : asController(t, controllerId, identityEpoch)
    const response = await caller.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    return {
        status: response.status,
        // biome-ignore lint/suspicious/noExplicitAny: test responses
        body: (await response.json()) as any,
    }
}

const archiveBytes = (bytes: number, fill = 7) =>
    new Uint8Array(bytes).fill(fill)

async function storeArchive(t: TestConvex, bytes = 64, fill = 7) {
    return await t.run(async (ctx) =>
        ctx.storage.store(new Blob([archiveBytes(bytes, fill)]))
    )
}

async function archiveSha256(bytes = 64, fill = 7) {
    const digest = await crypto.subtle.digest(
        'SHA-256',
        archiveBytes(bytes, fill)
    )
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
}

let clock = 0

async function backUp(
    t: TestConvex,
    options: {
        keyGeneration?: number
        createdAt?: number
        controllerId?: string
    } = {}
) {
    const storageId = await storeArchive(t)
    clock += 1
    return await post(
        t,
        '/backups/record',
        {
            storageId,
            sha256: await archiveSha256(),
            createdAt: options.createdAt ?? Date.now() + clock,
            bytes: 64,
            platformVersion: '2026.12.0',
            keyGeneration: options.keyGeneration ?? 1,
        },
        options.controllerId ?? HOME
    )
}

async function optIn(t: TestConvex, controllerId = HOME, identityEpoch = 1) {
    return await post(
        t,
        '/backups/opt-in',
        { on: true },
        controllerId,
        identityEpoch
    )
}

async function backups(t: TestConvex, controllerId = HOME) {
    return await t.run(async (ctx) =>
        (await ctx.db.query('cloudBackups').collect()).filter(
            (row) => row.controllerId === controllerId
        )
    )
}

async function keptDays(t: TestConvex) {
    return (await backups(t))
        .map((backup) => backup.createdAt / DAY)
        .sort((a, b) => a - b)
}

async function storedFiles(t: TestConvex) {
    return await t.run(async (ctx) => ctx.db.system.query('_storage').collect())
}

async function homeRow(t: TestConvex, controllerId = HOME) {
    return await t.run(
        async (ctx) =>
            (await ctx.db.query('cloudBackupHomes').collect()).find(
                (row) => row.controllerId === controllerId
            ) ?? null
    )
}

function expectAboutNow(value: number | null | undefined) {
    expect(value).toBeGreaterThanOrEqual(Date.now())
    expect(value).toBeLessThan(Date.now() + 1_000)
}

function grantToken(url: string): string {
    const token = new URL(url).searchParams.get('grant')
    if (!token) throw new Error('no grant in the url')
    return token
}

async function download(t: TestConvex, url: string, controllerId?: string) {
    const caller = controllerId ? asController(t, controllerId) : t
    const response = await caller.fetch(
        `/backups/download?grant=${encodeURIComponent(grantToken(url))}`,
        { method: 'GET' }
    )
    return response
}

describe('Entitlement', () => {
    test('comes from any Owner’s Plan', async () => {
        const t = setup()
        await seedHome(t, [
            { accountId: OWNER, role: 'owner' },
            { accountId: CO_OWNER, role: 'owner' },
        ])
        await setPlan(t, CO_OWNER, 'whale')

        expect(await optIn(t)).toEqual({ status: 200, body: { ok: true } })
        const status = await post(t, '/backups/status')
        expect(status.body).toMatchObject({
            optedIn: true,
            plan: 'whale',
            retention: 30,
            lapsedAt: null,
            deleteAt: null,
            backups: 0,
            usedBytes: 0,
            allowedBytes: 3_000_000_000,
        })
    })

    test('ignores a Member’s Plan', async () => {
        const t = setup()
        await seedHome(t, [
            { accountId: OWNER, role: 'owner' },
            { accountId: MEMBER, role: 'member' },
        ])
        await setPlan(t, MEMBER, 'whale')

        expect(await optIn(t)).toEqual({
            status: 403,
            body: { error: 'not_entitled' },
        })
    })

    test('ignores an Owner at an old identity epoch, an ended Owner and a route without a role', async () => {
        const t = setup()
        await seedHome(t, [
            { accountId: OWNER, role: 'owner', epoch: 2 },
            { accountId: CO_OWNER, role: 'owner', epoch: 1 },
            { accountId: MEMBER, role: 'owner', epoch: 2, state: 'ended' },
            { accountId: STRANGER, epoch: 2 },
        ])
        for (const account of [CO_OWNER, MEMBER, STRANGER]) {
            await setPlan(t, account, 'whale')
        }

        expect((await optIn(t, HOME, 2)).body).toEqual({
            error: 'not_entitled',
        })

        await setPlan(t, OWNER, 'supporter')
        expect((await optIn(t, HOME, 2)).body).toEqual({ ok: true })
        expect(
            (await post(t, '/backups/status', {}, HOME, 2)).body.retention
        ).toBe(7)
    })

    test('opt-in is refused for a Community-only Home', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'community')

        expect(await optIn(t)).toEqual({
            status: 403,
            body: { error: 'not_entitled' },
        })
        expect((await post(t, '/backups/status')).body).toEqual({
            optedIn: false,
            plan: 'community',
            retention: 0,
            lapsedAt: null,
            deleteAt: null,
            backups: 0,
            usedBytes: 0,
            allowedBytes: 0,
        })
    })

    test('every Controller endpoint needs a Controller session', async () => {
        const t = setup()
        await seedHome(t)
        for (const path of [
            '/backups/opt-in',
            '/backups/status',
            '/backups/upload-url',
            '/backups/record',
            '/backups/delete-older-generations',
        ]) {
            expect((await post(t, path, {}, null)).status, path).toBe(401)
            const asAccountSession = await asAccount(t, OWNER).fetch(path, {
                method: 'POST',
                body: '{}',
            })
            expect(asAccountSession.status, path).toBe(401)
        }
    })
})

describe('Uploading', () => {
    test('an upload URL is refused when the Home is not opted in', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')

        expect(await post(t, '/backups/upload-url')).toEqual({
            status: 403,
            body: { error: 'not_opted_in' },
        })
    })

    test('an upload URL is refused, and the lapse recorded, when the Home is no longer entitled', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        await t.run(async (ctx) => {
            const row = await ctx.db
                .query('accountPlans')
                .withIndex('by_account', (q) => q.eq('accountId', OWNER))
                .unique()
            if (row) await ctx.db.patch(row._id, { plan: 'community' })
        })

        expect(await post(t, '/backups/upload-url')).toEqual({
            status: 403,
            body: { error: 'not_entitled' },
        })
        expectAboutNow((await homeRow(t))?.lapsedAt)
    })

    test('an entitled, opted-in Home gets an upload URL and records its backup', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)

        const url = await post(t, '/backups/upload-url')
        expect(url.status).toBe(200)
        expect(typeof url.body.uploadUrl).toBe('string')

        const recorded = await backUp(t)
        expect(recorded.status).toBe(200)
        expect(recorded.body).toEqual({
            backupId: expect.any(String),
            deleted: 0,
        })
        const [row] = await backups(t)
        expect(row).toMatchObject({
            controllerId: HOME,
            bytes: 64,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
        })
    })

    test('a record whose size does not match is refused and its file deleted', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        const storageId = await storeArchive(t, 10)

        const result = await post(t, '/backups/record', {
            storageId,
            sha256: await archiveSha256(10),
            createdAt: Date.now(),
            bytes: 64,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
        })

        expect(result).toEqual({ status: 400, body: { error: 'malformed' } })
        expect(await storedFiles(t)).toEqual([])
        expect(await backups(t)).toEqual([])
    })

    test('a record of an unknown storage object or a malformed body is refused', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        const storageId = await storeArchive(t)
        await t.run(async (ctx) => ctx.storage.delete(storageId))

        for (const body of [
            {
                storageId,
                createdAt: 1,
                bytes: 64,
                platformVersion: 'x',
                keyGeneration: 1,
            },
            {
                storageId: 'not-an-id',
                createdAt: 1,
                bytes: 64,
                platformVersion: 'x',
                keyGeneration: 1,
            },
            { storageId },
        ]) {
            expect(await post(t, '/backups/record', body)).toEqual({
                status: 400,
                body: { error: 'malformed' },
            })
        }
    })

    test('a record must name the SHA-256 of what was uploaded, so another Home’s unrecorded upload is neither taken nor deleted', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        await seedHome(t, [{ accountId: OWNER, role: 'owner' }], OTHER_HOME)
        await optIn(t, OTHER_HOME)
        const storageId = await storeArchive(t, 64, 9)
        const body = {
            storageId,
            createdAt: Date.now(),
            bytes: 64,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
        }

        for (const sha256 of [await archiveSha256(), undefined]) {
            expect(
                await post(t, '/backups/record', { ...body, sha256 })
            ).toEqual({ status: 400, body: { error: 'malformed' } })
        }
        await setPlan(t, OWNER, 'community')
        expect(
            await post(t, '/backups/record', {
                ...body,
                sha256: await archiveSha256(),
            })
        ).toEqual({ status: 400, body: { error: 'malformed' } })
        await setPlan(t, OWNER, 'supporter')

        expect(await storedFiles(t)).toHaveLength(1)
        expect(await backups(t)).toEqual([])
        const theirs = await post(
            t,
            '/backups/record',
            { ...body, sha256: await archiveSha256(64, 9) },
            OTHER_HOME
        )
        expect(theirs.status).toBe(200)
    })

    test('recording the same archive twice keeps one backup', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        const storageId = await storeArchive(t)
        const body = {
            storageId,
            sha256: await archiveSha256(),
            createdAt: Date.now(),
            bytes: 64,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
        }

        const first = await post(t, '/backups/record', body)
        const again = await post(t, '/backups/record', body)

        expect(again).toEqual({
            status: 200,
            body: { backupId: first.body.backupId, deleted: 0 },
        })
        expect(await backups(t)).toHaveLength(1)
        await seedHome(t, [{ accountId: OWNER, role: 'owner' }], OTHER_HOME)
        await optIn(t, OTHER_HOME)
        expect(await post(t, '/backups/record', body, OTHER_HOME)).toEqual({
            status: 400,
            body: { error: 'malformed' },
        })
        expect(await storedFiles(t)).toHaveLength(1)
    })

    test('a record from a Home not opted in or not entitled deletes the file', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')

        expect((await backUp(t)).body).toEqual({ error: 'not_opted_in' })
        expect(await storedFiles(t)).toEqual([])

        await optIn(t)
        await setPlan(t, OWNER, 'community')
        expect(await backUp(t)).toEqual({
            status: 403,
            body: { error: 'not_entitled' },
        })
        expect(await storedFiles(t)).toEqual([])
    })
})

describe('Unrecorded uploads', () => {
    test('the sweep deletes an upload nobody recorded once it is six hours old', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        expect((await backUp(t)).status).toBe(200)
        const recorded = (await backups(t))[0]?.storageId
        const unrecorded = await storeArchive(t, 64, 9)

        vi.advanceTimersByTime(6 * 60 * 60 * 1000 - 1_000)
        await t.mutation(internal.cloudBackups.sweep, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)
        expect((await storedFiles(t)).map((file) => file._id).sort()).toEqual(
            [recorded, unrecorded].sort()
        )

        vi.advanceTimersByTime(2_000)
        const fresh = await storeArchive(t, 64, 3)
        await t.mutation(internal.cloudBackups.sweep, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)
        expect((await storedFiles(t)).map((file) => file._id).sort()).toEqual(
            [recorded, fresh].sort()
        )
    })
})

describe('Retention', () => {
    test.each([
        ['supporter', 7],
        ['whale', 30],
    ] as const)('keeps the newest backups on %s: %i', async (plan, kept) => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, plan)
        await optIn(t)

        for (let day = 1; day <= kept; day++) {
            expect(
                (await backUp(t, { createdAt: day * DAY })).body.deleted
            ).toBe(0)
        }
        const next = await backUp(t, { createdAt: (kept + 1) * DAY })

        expect(next.body.deleted).toBe(1)
        expect(await keptDays(t)).toEqual(
            Array.from({ length: kept }, (_, n) => n + 2)
        )
        expect(await storedFiles(t)).toHaveLength(kept)
    })

    test('never deletes the backup just recorded, even when it has the oldest date', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        for (let day = 2; day <= 8; day++) {
            await backUp(t, { createdAt: day * DAY })
        }

        const late = await backUp(t, { createdAt: DAY })

        expect(late.status).toBe(200)
        expect(await keptDays(t)).toEqual([1, 3, 4, 5, 6, 7, 8])
    })

    test('backups dated by a clock that was ahead are replaced once the clock is right', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        for (let day = 9_001; day <= 9_007; day++) {
            await backUp(t, { createdAt: day * DAY })
        }

        for (let day = 1; day <= 3; day++) {
            await backUp(t, { createdAt: day * DAY })
        }
        expect(await keptDays(t)).toEqual([1, 2, 3, 9_004, 9_005, 9_006, 9_007])

        for (let day = 4; day <= 7; day++) {
            await backUp(t, { createdAt: day * DAY })
        }
        expect(await keptDays(t)).toEqual([1, 2, 3, 4, 5, 6, 7])
        expect(await storedFiles(t)).toHaveLength(7)
    })

    test('backups dated by a clock that was behind are kept as the newest', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        for (let day = 101; day <= 107; day++) {
            await backUp(t, { createdAt: day * DAY })
        }

        for (let day = 1; day <= 3; day++) {
            await backUp(t, { createdAt: day * DAY })
        }
        expect(await keptDays(t)).toEqual([1, 2, 3, 104, 105, 106, 107])

        await backUp(t, { createdAt: 111 * DAY })
        expect(await keptDays(t)).toEqual([1, 2, 3, 105, 106, 107, 111])
    })

    test('a drop from the larger Plan keeps extra backups until the next recorded backup', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'whale')
        await optIn(t)
        for (let day = 1; day <= 10; day++) {
            await backUp(t, { createdAt: day * DAY })
        }

        await setPlan(t, OWNER, 'supporter')
        await t.mutation(internal.cloudBackups.sweep, {})
        expect((await post(t, '/backups/status')).body).toMatchObject({
            plan: 'supporter',
            retention: 7,
            backups: 10,
        })

        const next = await backUp(t, { createdAt: 11 * DAY })
        expect(next.body.deleted).toBe(4)
        expect(await keptDays(t)).toEqual([5, 6, 7, 8, 9, 10, 11])
    })

    test('an upgrade keeps more from the next backup on', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        for (let day = 1; day <= 7; day++) {
            await backUp(t, { createdAt: day * DAY })
        }
        await setPlan(t, OWNER, 'whale')

        const next = await backUp(t, { createdAt: 8 * DAY })

        expect(next.body.deleted).toBe(0)
        expect(await keptDays(t)).toHaveLength(8)
    })
})

describe('Storage caps', () => {
    const MB = 1_000_000
    const HOME_CAP = PLAN_CATALOG.supporter.homeBytes

    beforeEach(() => {
        vi.stubEnv('PLANS_ENFORCE_STORAGE', 'true')
    })

    async function keep(
        t: TestConvex,
        sizes: number[],
        options: {
            controllerId?: string
            keyGeneration?: number
            firstDay?: number
        } = {}
    ) {
        const ids = []
        for (const [index, bytes] of sizes.entries()) {
            const storageId = await storeArchive(t)
            ids.push(
                await t.run(async (ctx) =>
                    ctx.db.insert('cloudBackups', {
                        controllerId: options.controllerId ?? HOME,
                        createdAt: ((options.firstDay ?? 1) + index) * DAY,
                        bytes,
                        platformVersion: '2026.12.0',
                        keyGeneration: options.keyGeneration ?? 1,
                        storageId,
                    })
                )
            )
        }
        return ids
    }

    async function cappedHome(plan: Plan = 'supporter') {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, plan)
        await optIn(t)
        return t
    }

    async function homeOnSameAccount(t: TestConvex, controllerId = OTHER_HOME) {
        await seedHome(t, [{ accountId: OWNER, role: 'owner' }], controllerId)
        await optIn(t, controllerId)
    }

    const usage = async (t: TestConvex, controllerId = HOME) => {
        const { usedBytes, allowedBytes } = (
            await post(t, '/backups/status', {}, controllerId)
        ).body
        return { usedBytes, allowedBytes }
    }

    test('a backup that exactly fills the cap is kept with every other one', async () => {
        const t = await cappedHome()
        await keep(t, [500 * MB, 500 * MB - 64])

        const recorded = await backUp(t)

        expect(recorded.body.deleted).toBe(0)
        expect(await usage(t)).toEqual({
            usedBytes: HOME_CAP,
            allowedBytes: HOME_CAP,
        })
    })

    test('over the cap, the oldest backups go until the new one fits', async () => {
        const t = await cappedHome()
        await keep(t, [200 * MB, 200 * MB, 200 * MB, 200 * MB, 200 * MB])

        const recorded = await backUp(t, { createdAt: 6 * DAY })

        expect(recorded.body.deleted).toBe(1)
        expect(await keptDays(t)).toEqual([2, 3, 4, 5, 6])
        expect(await storedFiles(t)).toHaveLength(5)
    })

    test('backups past retention go before the cap is checked', async () => {
        const t = await cappedHome()
        await keep(t, [900 * MB, ...Array(7).fill(100 * MB)])

        const recorded = await backUp(t, { createdAt: 9 * DAY })

        expect(recorded.body.deleted).toBe(2)
        expect(await keptDays(t)).toEqual([3, 4, 5, 6, 7, 8, 9])
    })

    test('a Home already over the cap loses nothing until its next backup', async () => {
        const t = await cappedHome()
        await keep(t, [600 * MB, 600 * MB, 600 * MB])

        await t.mutation(internal.cloudBackups.sweep, {})
        await post(t, '/backups/status')
        await post(t, '/backups/upload-url')
        expect(await keptDays(t)).toEqual([1, 2, 3])

        expect((await backUp(t, { createdAt: 4 * DAY })).body.deleted).toBe(2)
        expect(await keptDays(t)).toEqual([3, 4])
    })

    test('a backup that doesn’t fit beside the latest one is refused, and nothing else changes', async () => {
        const t = await cappedHome()
        const before = [100 * MB, 100 * MB, HOME_CAP - 63]
        await keep(t, before)
        const files = (await storedFiles(t)).map((file) => file._id)

        expect(await backUp(t, { createdAt: 4 * DAY })).toEqual({
            status: 413,
            body: { error: 'storage_limit' },
        })

        expect((await backups(t)).map((backup) => backup.bytes)).toEqual(before)
        expect((await storedFiles(t)).map((file) => file._id)).toEqual(files)
        const owner = asAccount(t, OWNER)
        for (const { _id } of await backups(t)) {
            const { url } = await owner.mutation(
                api.cloudBackups.downloadGrant,
                { backupId: _id }
            )
            expect((await download(t, url)).status).toBe(302)
        }
    })

    test('a refusal keeps backups past retention too', async () => {
        const t = await cappedHome()
        await keep(t, [...Array(9).fill(MB), HOME_CAP])

        expect((await backUp(t, { createdAt: 11 * DAY })).status).toBe(413)

        expect(await backups(t)).toHaveLength(10)
    })

    test('the size comes from storage, not from the Controller', async () => {
        const t = await cappedHome()
        await keep(t, [HOME_CAP - 63])
        const storageId = await storeArchive(t)

        const understated = await post(t, '/backups/record', {
            storageId,
            sha256: await archiveSha256(),
            createdAt: 2 * DAY,
            bytes: 1,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
        })

        expect(understated.status).toBe(400)
        expect(await backups(t)).toHaveLength(1)
        expect(await storedFiles(t)).toHaveLength(1)
    })

    test('caps wait for their switch', async () => {
        vi.stubEnv('PLANS_ENFORCE_STORAGE', '')
        const t = await cappedHome()
        await keep(t, [HOME_CAP, HOME_CAP])

        expect((await backUp(t, { createdAt: 3 * DAY })).body.deleted).toBe(0)
        expect(
            await post(t, '/backups/upload-url', { keyGeneration: 1 })
        ).toEqual({ status: 200, body: { uploadUrl: expect.any(String) } })
    })

    test('a Trial Home gets one Home’s cap and uses nobody’s Account', async () => {
        const t = setup()
        await seedHome(t)
        await t.run(async (ctx) => {
            await ctx.db.insert('trials', {
                controllerId: HOME,
                startedAt: Date.now(),
                endsAt: Date.now() + 30 * DAY,
            })
        })
        await optIn(t)
        await keep(t, [100 * MB, HOME_CAP - 64])

        expect((await backUp(t, { createdAt: 3 * DAY })).body.deleted).toBe(1)
        expect((await backUp(t, { createdAt: 4 * DAY })).body.deleted).toBe(1)
        expect(await usage(t)).toEqual({
            usedBytes: 128,
            allowedBytes: HOME_CAP,
        })
        expect(
            (await asAccount(t, OWNER).query(api.plans.overview, {})).usedBytes
        ).toBe(0)
    })

    test('a Home on the larger Plan stops at its own cap', async () => {
        const t = await cappedHome('whale')
        await keep(t, [PLAN_CATALOG.whale.homeBytes - 63])

        expect((await backUp(t, { createdAt: 2 * DAY })).status).toBe(413)
    })

    test('the Account cap thins the uploading Home and never another one', async () => {
        const t = await cappedHome()
        await homeOnSameAccount(t)
        await keep(t, [200 * MB, 200 * MB, 100 * MB])
        await keep(t, [100 * MB, 400 * MB], { controllerId: OTHER_HOME })
        expect(await usage(t)).toEqual({
            usedBytes: 500 * MB,
            allowedBytes: 500 * MB,
        })

        expect((await backUp(t, { createdAt: 4 * DAY })).body.deleted).toBe(1)
        expect(await keptDays(t)).toEqual([2, 3, 4])
        expect(await backups(t, OTHER_HOME)).toHaveLength(2)
    })

    test('a Home is refused when the Account’s other Homes leave no room', async () => {
        const t = await cappedHome()
        await homeOnSameAccount(t)
        await keep(t, [500 * MB, 500 * MB], { controllerId: OTHER_HOME })

        expect((await backUp(t)).body).toEqual({ error: 'storage_limit' })
        expect(await backups(t, OTHER_HOME)).toHaveLength(2)
        expect(await storedFiles(t)).toHaveLength(2)
    })

    test('uploads recorded at once for two Homes stay within the Account cap', async () => {
        const t = await cappedHome()
        await homeOnSameAccount(t)
        await keep(t, [HOME_CAP / 2 - 32])
        await keep(t, [HOME_CAP / 2 - 64], { controllerId: OTHER_HOME })

        const results = await Promise.all([
            backUp(t, { createdAt: 2 * DAY }),
            backUp(t, { createdAt: 2 * DAY, controllerId: OTHER_HOME }),
        ])

        expect(results.map((result) => result.status).sort()).toEqual([
            200, 413,
        ])
        const { usedBytes } = await asAccount(t, OWNER).query(
            api.plans.overview,
            {}
        )
        expect(usedBytes).toBeLessThanOrEqual(
            PLAN_CATALOG.supporter.accountBytes
        )
    })

    test('a key rotation completes at the cap', async () => {
        const t = await cappedHome()
        await keep(t, [500 * MB, 500 * MB])

        const rotated = await backUp(t, {
            createdAt: 3 * DAY,
            keyGeneration: 2,
        })
        expect(rotated.status).toBe(200)

        expect(
            (
                await post(t, '/backups/delete-older-generations', {
                    keyGeneration: 2,
                })
            ).status
        ).toBe(200)
        expect(await backups(t)).toEqual([
            expect.objectContaining({ keyGeneration: 2, bytes: 64 }),
        ])
        expect(await storedFiles(t)).toHaveLength(1)
    })

    test('a rotation completes beside one old backup that fills the cap', async () => {
        const t = await cappedHome()
        await keep(t, [HOME_CAP])

        expect(
            (await backUp(t, { createdAt: 2 * DAY, keyGeneration: 2 })).status
        ).toBe(200)
        expect(await keptDays(t)).toEqual([2])
    })

    test('a rotation that can’t fit even alone keeps the old backups', async () => {
        const t = await cappedHome()
        await homeOnSameAccount(t)
        await keep(t, [HOME_CAP], { controllerId: OTHER_HOME })
        await keep(t, [MB])

        expect(
            (await backUp(t, { createdAt: 2 * DAY, keyGeneration: 2 })).status
        ).toBe(413)
        expect(await keptDays(t)).toEqual([1])
    })

    test('the upload URL says how large the backup may be, to a Controller that names its key generation', async () => {
        const t = await cappedHome()
        await keep(t, [300 * MB, 400 * MB])
        const remaining = async (body: object) =>
            (await post(t, '/backups/upload-url', body)).body.remainingBytes

        expect(await remaining({})).toBeUndefined()
        expect(await remaining({ keyGeneration: 1 })).toBe(600 * MB)
        expect(await remaining({ keyGeneration: 2 })).toBe(HOME_CAP)
        expect(
            await post(t, '/backups/upload-url', { keyGeneration: 'one' })
        ).toEqual({ status: 400, body: { error: 'malformed' } })
    })

    test.each([
        ['ahead', 9_001, 1],
        ['behind', 1, 101],
    ])('at the cap, the backup recorded last stays after a clock was %s', async (_clock, firstDay, nextDay) => {
        const t = await cappedHome()
        await keep(t, [500 * MB], { firstDay })
        await keep(t, [500 * MB], { firstDay: nextDay })

        const recorded = await backUp(t, { createdAt: (nextDay + 1) * DAY })

        expect(recorded.body.deleted).toBe(1)
        expect(await keptDays(t)).toEqual([nextDay, nextDay + 1])
    })

    test('the upload URL allows exactly what recording accepts after a clock was ahead', async () => {
        const t = await cappedHome()
        await keep(t, [500 * MB], { firstDay: 9_001 })
        await keep(t, [HOME_CAP - 64])

        expect(
            (await post(t, '/backups/upload-url', { keyGeneration: 1 })).body
                .remainingBytes
        ).toBe(64)
        expect((await backUp(t, { createdAt: 2 * DAY })).status).toBe(200)
        expect(await keptDays(t)).toEqual([1, 2])
    })

    test('a rotation completes at the cap after a clock was ahead', async () => {
        const t = await cappedHome()
        await keep(t, [500 * MB, 500 * MB], { firstDay: 9_001 })
        const remaining = async () =>
            (await post(t, '/backups/upload-url', { keyGeneration: 2 })).body
                .remainingBytes

        expect(await remaining()).toBe(HOME_CAP)
        expect(
            (await backUp(t, { createdAt: DAY, keyGeneration: 2 })).body.deleted
        ).toBe(1)
        expect(await remaining()).toBe(HOME_CAP - 64)
        await post(t, '/backups/delete-older-generations', { keyGeneration: 2 })
        expect(await keptDays(t)).toEqual([1])
    })

    test('an Owner sees the same usage the cap is checked against', async () => {
        const t = await cappedHome()
        await homeOnSameAccount(t)
        await keep(t, [320 * MB])
        await keep(t, [600 * MB], { controllerId: OTHER_HOME })
        const owner = asAccount(t, OWNER)
        const expected = { usedBytes: 320 * MB, allowedBytes: 400 * MB }

        expect(await usage(t)).toEqual(expected)
        expect(
            await owner.query(api.cloudBackups.listForHome, {
                controllerId: HOME,
            })
        ).toMatchObject(expected)
        expect(
            (await owner.query(api.plans.home, { controllerId: HOME })).backup
        ).toMatchObject(expected)
    })

    describe('what a new backup replaces', () => {
        const backup = (day: number, bytes: number, recorded = day) =>
            ({
                _creationTime: recorded,
                createdAt: day,
                bytes,
                keyGeneration: 1,
            }) as Doc<'cloudBackups'>
        const days = (replaced: Array<Doc<'cloudBackups'>> | null) =>
            replaced?.map((old) => old.createdAt) ?? null

        test('one oversized backup replaces nothing', () => {
            const existing = [backup(3, 10), backup(2, 10), backup(1, 10)]
            expect(
                days(replacedBy(backup(4, 101), existing, 7, 100))
            ).toBeNull()
            expect(days(replacedBy(backup(4, 91), existing, 7, 100))).toBeNull()
            expect(days(replacedBy(backup(4, 90), existing, 7, 100))).toEqual([
                1, 2,
            ])
        })

        test('the order backups were recorded in counts, not their dates', () => {
            const existing = [
                backup(9, 40, 1),
                backup(8, 40, 2),
                backup(7, 10, 3),
            ]
            expect(days(replacedBy(backup(1, 50), existing, 7, 100))).toEqual([
                9,
            ])
            expect(days(replacedBy(backup(1, 90), existing, 7, 100))).toEqual([
                9, 8,
            ])
            expect(days(replacedBy(backup(1, 91), existing, 7, 100))).toBeNull()
        })

        test('the first backup is refused when it is over the cap', () => {
            expect(replacedBy(backup(1, 101), [], 7, 100)).toBeNull()
            expect(replacedBy(backup(1, 100), [], 7, 100)).toEqual([])
        })
    })
})

describe('Grace after entitlement lapses', () => {
    async function lapsedHome() {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        await backUp(t)
        await setPlan(t, OWNER, 'community')
        return t
    }

    test('a Plan change starts the grace and refuses uploads at once', async () => {
        const t = await lapsedHome()
        const lapsedAt = (await homeRow(t))?.lapsedAt ?? 0
        expectAboutNow(lapsedAt)
        expect((await post(t, '/backups/upload-url')).body).toEqual({
            error: 'not_entitled',
        })
        expect((await post(t, '/backups/status')).body).toMatchObject({
            optedIn: true,
            plan: 'community',
            retention: 0,
            lapsedAt,
            deleteAt: lapsedAt + 30 * DAY,
            backups: 1,
        })
    })

    test('listing and download grants keep working during the grace', async () => {
        const t = await lapsedHome()
        vi.advanceTimersByTime(29 * DAY)
        await t.mutation(internal.cloudBackups.sweep, {})

        const owner = asAccount(t, OWNER)
        const listed = await owner.query(api.cloudBackups.listForHome, {
            controllerId: HOME,
        })
        expect(listed.backups).toHaveLength(1)
        const [backup] = listed.backups
        if (!backup) throw new Error('no backup')
        const grant = await owner.mutation(api.cloudBackups.downloadGrant, {
            backupId: backup.backupId,
        })
        expect((await download(t, grant.url)).status).toBe(302)
    })

    test('the hourly sweep deletes the backups 30 days after the lapse, not before', async () => {
        const t = await lapsedHome()

        const lapsedAt = (await homeRow(t))?.lapsedAt ?? 0

        vi.setSystemTime(lapsedAt + 30 * DAY - 1_000)
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await backups(t)).toHaveLength(1)

        vi.setSystemTime(lapsedAt + 30 * DAY)
        await t.mutation(internal.cloudBackups.sweep, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)
        expect(await backups(t)).toEqual([])
        expect(await storedFiles(t)).toEqual([])
    })

    test('the sweep notices a lapse no webhook reported', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        await t.run(async (ctx) => {
            const row = await ctx.db
                .query('accountPlans')
                .withIndex('by_account', (q) => q.eq('accountId', OWNER))
                .unique()
            if (row) await ctx.db.delete(row._id)
        })

        await t.mutation(internal.cloudBackups.sweep, {})

        expectAboutNow((await homeRow(t))?.lapsedAt)
    })

    test('entitlement returning clears the lapse', async () => {
        const t = await lapsedHome()
        vi.advanceTimersByTime(10 * DAY)

        await setPlan(t, OWNER, 'whale')

        expect((await homeRow(t))?.lapsedAt).toBeUndefined()
        expect((await post(t, '/backups/upload-url')).status).toBe(200)
        vi.advanceTimersByTime(30 * DAY)
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await backups(t)).toHaveLength(1)
    })

    test('a routing projection that ends the last paying Owner starts the grace', async () => {
        const t = setup()
        const secret = new Uint8Array(32).fill(7)
        await seedHome(t, [{ accountId: OWNER, role: 'owner' }])
        await t.run(async (ctx) => {
            const controller = await ctx.db
                .query('controllers')
                .withIndex('by_controller_id', (q) =>
                    q.eq('controllerId', HOME)
                )
                .unique()
            if (controller) {
                await ctx.db.patch(controller._id, {
                    publicKey: btoa(
                        String.fromCharCode(...ed25519PublicKey(secret))
                    ),
                })
            }
        })
        await setPlan(t, CO_OWNER, 'supporter')
        const publish = async (state: 'active' | 'ended', sequence: number) =>
            await post(t, '/membership/publish', {
                signed: await signMembershipProjection(
                    {
                        controllerId: HOME,
                        identityEpoch: 1,
                        membershipId: 'membership-co-owner',
                        accountId: CO_OWNER,
                        state,
                        role: 'owner',
                        sequence,
                        accessClientIds: state === 'active' ? ['ac-9'] : [],
                    },
                    ed25519Signer(secret)
                ),
            })

        expect((await publish('active', 1)).body).toEqual({
            outcome: 'stored',
        })
        expect((await optIn(t)).body).toEqual({ ok: true })

        await publish('ended', 2)
        expectAboutNow((await homeRow(t))?.lapsedAt)

        await publish('active', 3)
        expect((await homeRow(t))?.lapsedAt).toBeUndefined()
    })
})

describe('Opting out', () => {
    test('deletes every Cloud backup, its files and grants, and is safe to repeat', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'whale')
        await optIn(t)
        await backUp(t)
        await backUp(t)
        const [backup] = await backups(t)
        if (!backup) throw new Error('no backup')
        await asAccount(t, OWNER).mutation(api.cloudBackups.downloadGrant, {
            backupId: backup._id,
        })

        expect(await post(t, '/backups/opt-in', { on: false })).toEqual({
            status: 200,
            body: { ok: true, deleted: 2 },
        })
        expect(await backups(t)).toEqual([])
        expect(await storedFiles(t)).toEqual([])
        expect(
            await t.run(async (ctx) =>
                ctx.db.query('cloudBackupGrants').collect()
            )
        ).toEqual([])
        expect((await homeRow(t))?.optedIn).toBe(false)

        expect(await post(t, '/backups/opt-in', { on: false })).toEqual({
            status: 200,
            body: { ok: true, deleted: 0 },
        })
        expect((await post(t, '/backups/upload-url')).body).toEqual({
            error: 'not_opted_in',
        })
    })

    test('opting in twice is fine', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        expect(await optIn(t)).toEqual({ status: 200, body: { ok: true } })
        expect(await optIn(t)).toEqual({ status: 200, body: { ok: true } })
        expect(await post(t, '/backups/opt-in', { on: 'yes' })).toEqual({
            status: 400,
            body: { error: 'malformed' },
        })
    })
})

describe('Deleting a Home', () => {
    test('deregistering deletes its Cloud backups, files, grants and opt-in, and no other Home’s', async () => {
        const t = setup()
        await seedHome(t)
        await seedHome(t, [{ accountId: OWNER, role: 'owner' }], OTHER_HOME)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        await optIn(t, OTHER_HOME)
        await backUp(t)
        await backUp(t, { controllerId: OTHER_HOME })
        const [backup] = await backups(t)
        if (!backup) throw new Error('no backup')
        await asAccount(t, OWNER).mutation(api.cloudBackups.downloadGrant, {
            backupId: backup._id,
        })

        const response = await asController(t, HOME).fetch(
            '/controllers/deregister',
            { method: 'POST' }
        )

        expect(response.status).toBe(200)
        expect(await backups(t)).toEqual([])
        expect(await homeRow(t)).toBeNull()
        expect(
            await t.run(async (ctx) =>
                ctx.db.query('cloudBackupGrants').collect()
            )
        ).toEqual([])
        expect(await backups(t, OTHER_HOME)).toHaveLength(1)
        expect(await homeRow(t, OTHER_HOME)).not.toBeNull()
        expect(await storedFiles(t)).toHaveLength(1)
    })
})

describe('Deleting older key generations', () => {
    async function homeWithGenerations(generations: number[]) {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'whale')
        await optIn(t)
        for (const keyGeneration of generations) {
            await backUp(t, { keyGeneration })
        }
        return t
    }

    test('deletes backups under older generations once a current one exists', async () => {
        const t = await homeWithGenerations([1, 1, 2, 3])

        expect(
            await post(t, '/backups/delete-older-generations', {
                keyGeneration: 2,
            })
        ).toEqual({ status: 200, body: { deleted: 2 } })
        expect((await backups(t)).map((b) => b.keyGeneration).sort()).toEqual([
            2, 3,
        ])
        expect(await storedFiles(t)).toHaveLength(2)
    })

    test('deletes nothing without a backup under the current generation', async () => {
        const t = await homeWithGenerations([1, 1])

        expect(
            await post(t, '/backups/delete-older-generations', {
                keyGeneration: 2,
            })
        ).toEqual({ status: 409, body: { error: 'no_current_backup' } })
        expect(await backups(t)).toHaveLength(2)
        expect(
            await post(t, '/backups/delete-older-generations', {
                keyGeneration: 'two',
            })
        ).toEqual({ status: 400, body: { error: 'malformed' } })
    })
})

describe("Restoring another Controller's backup", () => {
    test('a Controller learns the identity epoch another Controller runs at', async () => {
        const t = setup()
        await seedHome(t, [
            { accountId: OWNER, role: 'owner', epoch: 2 },
            { accountId: CO_OWNER, role: 'owner', epoch: 3 },
        ])

        expect(
            await post(
                t,
                '/backups/identity-epoch',
                { controllerId: HOME },
                NEW_HARDWARE
            )
        ).toEqual({ status: 200, body: { identityEpoch: 3 } })
        expect(
            await post(
                t,
                '/backups/identity-epoch',
                { controllerId: OTHER_HOME },
                NEW_HARDWARE
            )
        ).toEqual({ status: 200, body: { identityEpoch: null } })
        expect(
            await post(t, '/backups/identity-epoch', {}, NEW_HARDWARE)
        ).toEqual({ status: 400, body: { error: 'malformed' } })
        expect(
            await post(
                t,
                '/backups/identity-epoch',
                { controllerId: HOME },
                null
            )
        ).toMatchObject({ status: 401 })
    })
})

describe('Account functions', () => {
    async function homeWithBackup() {
        const t = setup()
        await seedHome(t, [
            { accountId: OWNER, role: 'owner' },
            { accountId: MEMBER, role: 'member' },
        ])
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        await backUp(t, { createdAt: 1_000, keyGeneration: 1 })
        await backUp(t, { createdAt: 2_000, keyGeneration: 2 })
        const listed = await asAccount(t, OWNER).query(
            api.cloudBackups.listForHome,
            { controllerId: HOME }
        )
        const newest = listed.backups[0]
        if (!newest) throw new Error('no backup')
        return { t, listed, backupId: newest.backupId }
    }

    test('an Owner lists a Home’s backups newest first', async () => {
        const { listed } = await homeWithBackup()

        expect(listed).toEqual({
            optedIn: true,
            plan: 'supporter',
            retention: 7,
            lapsedAt: null,
            deleteAt: null,
            usedBytes: 128,
            allowedBytes: 1_000_000_000,
            backups: [
                {
                    backupId: expect.any(String),
                    createdAt: 2_000,
                    bytes: 64,
                    platformVersion: '2026.12.0',
                    keyGeneration: 2,
                },
                {
                    backupId: expect.any(String),
                    createdAt: 1_000,
                    bytes: 64,
                    platformVersion: '2026.12.0',
                    keyGeneration: 1,
                },
            ],
        })
    })

    test('lists are ordered by the Controller’s date, not by when a backup was recorded', async () => {
        const { t } = await homeWithBackup()
        await backUp(t, { createdAt: 1_500 })
        const owner = asAccount(t, OWNER)

        const { backups: listed } = await owner.query(
            api.cloudBackups.listForHome,
            { controllerId: HOME }
        )
        const [mine] = await owner.query(api.cloudBackups.listMine, {})

        expect(listed.map((b) => b.createdAt)).toEqual([2_000, 1_500, 1_000])
        expect(mine?.backups).toEqual(listed)
    })

    test('listMine names every Home the caller owns that has backups', async () => {
        const { t } = await homeWithBackup()
        await seedHome(t, [{ accountId: OWNER, role: 'owner' }], OTHER_HOME)

        const mine = await asAccount(t, OWNER).query(
            api.cloudBackups.listMine,
            {}
        )
        expect(mine).toEqual([
            {
                controllerId: HOME,
                name: `Home ${HOME.slice(-4)}`,
                backups: [
                    expect.objectContaining({ createdAt: 2_000 }),
                    expect.objectContaining({ createdAt: 1_000 }),
                ],
            },
        ])
        expect(
            await asAccount(t, MEMBER).query(api.cloudBackups.listMine, {})
        ).toEqual([])
    })

    test('only an Owner lists, grants or removes', async () => {
        const { t, backupId } = await homeWithBackup()

        for (const account of [MEMBER, STRANGER]) {
            const caller = asAccount(t, account)
            await expect(
                caller.query(api.cloudBackups.listForHome, {
                    controllerId: HOME,
                })
            ).rejects.toThrow('forbidden')
            await expect(
                caller.mutation(api.cloudBackups.downloadGrant, { backupId })
            ).rejects.toThrow('forbidden')
            await expect(
                caller.mutation(api.cloudBackups.remove, { backupId })
            ).rejects.toThrow('forbidden')
        }
        await expect(
            t.query(api.cloudBackups.listForHome, { controllerId: HOME })
        ).rejects.toThrow('Not authenticated')
        await expect(
            asController(t, HOME).mutation(api.cloudBackups.downloadGrant, {
                backupId,
            })
        ).rejects.toThrow('Not authenticated')
    })

    test('an Owner removes one backup with its file', async () => {
        const { t, backupId } = await homeWithBackup()

        await asAccount(t, OWNER).mutation(api.cloudBackups.remove, {
            backupId,
        })

        expect((await backups(t)).map((b) => b.createdAt)).toEqual([1_000])
        expect(await storedFiles(t)).toHaveLength(1)
    })

    test('a grant is redeemed once, by redirect to the archive', async () => {
        const { t, backupId } = await homeWithBackup()
        const grant = await asAccount(t, OWNER).mutation(
            api.cloudBackups.downloadGrant,
            { backupId }
        )

        expect(
            grant.url.startsWith(`${SITE_URL}/backups/download?grant=`)
        ).toBe(true)
        expectAboutNow(grant.expiresAt - 10 * 60_000)
        const first = await download(t, grant.url)
        expect(first.status).toBe(302)
        expect(first.headers.get('Location')).toMatch(/^https:\/\//)

        const again = await download(t, grant.url)
        expect(again.status).toBe(404)
        expect(await again.json()).toEqual({ error: 'grant_not_found' })
    })

    test('an expired or unknown grant is refused', async () => {
        const { t, backupId } = await homeWithBackup()
        const grant = await asAccount(t, OWNER).mutation(
            api.cloudBackups.downloadGrant,
            { backupId }
        )
        vi.advanceTimersByTime(10 * 60_000 + 1)

        expect((await download(t, grant.url)).status).toBe(404)
        const unknown = await t.fetch('/backups/download?grant=nope', {
            method: 'GET',
        })
        expect(unknown.status).toBe(404)
        expect(
            (await t.fetch('/backups/download', { method: 'GET' })).status
        ).toBe(404)
    })

    test('stores only a hash of the grant token', async () => {
        const { t, backupId } = await homeWithBackup()
        const grant = await asAccount(t, OWNER).mutation(
            api.cloudBackups.downloadGrant,
            { backupId }
        )

        const rows = await t.run(async (ctx) =>
            JSON.stringify(await ctx.db.query('cloudBackupGrants').collect())
        )
        expect(rows.includes(grantToken(grant.url))).toBe(false)
    })

    describe('a grant for a Controller', () => {
        test('works for the backup’s own Controller and nobody else', async () => {
            const { t, backupId } = await homeWithBackup()
            const owner = asAccount(t, OWNER)
            const grant = () =>
                owner.mutation(api.cloudBackups.downloadGrant, {
                    backupId,
                    forControllerId: HOME,
                })

            const wrong = await grant()
            expect((await download(t, wrong.url, OTHER_HOME)).status).toBe(403)
            expect((await download(t, wrong.url)).status).toBe(403)
            expect((await download(t, wrong.url, HOME)).status).toBe(302)
        })

        test('works for an unclaimed Controller whose Claim window is open', async () => {
            const { t, backupId } = await homeWithBackup()
            await seedHome(t, [], NEW_HARDWARE)
            await t.run(async (ctx) => {
                await ctx.db.insert('openClaimWindows', {
                    controllerId: NEW_HARDWARE,
                    publicNetwork: '203.0.113.7',
                    expiresAt: Date.now() + 60_000,
                })
            })

            const grant = await asAccount(t, OWNER).mutation(
                api.cloudBackups.downloadGrant,
                { backupId, forControllerId: NEW_HARDWARE }
            )

            expect((await download(t, grant.url, NEW_HARDWARE)).status).toBe(
                302
            )
        })

        test('is refused for a Controller that is unregistered, claimed or has no open Claim window', async () => {
            const { t, backupId } = await homeWithBackup()
            const owner = asAccount(t, OWNER)
            const refused = async (forControllerId: string) =>
                await expect(
                    owner.mutation(api.cloudBackups.downloadGrant, {
                        backupId,
                        forControllerId,
                    })
                ).rejects.toThrow('forbidden')

            await refused(NEW_HARDWARE)

            await seedHome(t, [], NEW_HARDWARE)
            await refused(NEW_HARDWARE)
            await t.run(async (ctx) => {
                await ctx.db.insert('openClaimWindows', {
                    controllerId: NEW_HARDWARE,
                    publicNetwork: '203.0.113.7',
                    expiresAt: Date.now() - 1,
                })
            })
            await refused(NEW_HARDWARE)

            await seedHome(
                t,
                [{ accountId: STRANGER, role: 'owner' }],
                OTHER_HOME
            )
            await t.run(async (ctx) => {
                await ctx.db.insert('openClaimWindows', {
                    controllerId: OTHER_HOME,
                    publicNetwork: '203.0.113.7',
                    expiresAt: Date.now() + 60_000,
                })
            })
            await refused(OTHER_HOME)
        })
    })
})

describe('Privacy', () => {
    test('a record stores no field it was not asked to, such as a Backup key', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, OWNER, 'supporter')
        await optIn(t)
        const storageId = await storeArchive(t)

        await post(t, '/backups/record', {
            storageId,
            sha256: await archiveSha256(),
            createdAt: Date.now(),
            bytes: 64,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
            backupKey: 'BACKUP-KEY-SECRET',
            recoveryKey: 'RECOVERY-KEY-SECRET',
        })

        const rows = await t.run(async (ctx) =>
            JSON.stringify([
                ...(await ctx.db.query('cloudBackups').collect()),
                ...(await ctx.db.query('cloudBackupHomes').collect()),
            ])
        )
        expect(rows).not.toContain('SECRET')
    })

    test('refusals carry a code and never echo their input', async () => {
        const t = setup()
        await seedHome(t)
        const marker = 'ECHO-MARKER-1234'
        const responses = [
            await post(t, '/backups/opt-in', { on: marker }),
            await post(t, '/backups/record', { storageId: marker }),
            await post(t, '/backups/delete-older-generations', {
                keyGeneration: marker,
            }),
            await post(t, '/backups/upload-url', { marker }),
        ]
        for (const response of responses) {
            expect(JSON.stringify(response.body)).not.toContain(marker)
            expect(Object.keys(response.body)).toEqual(['error'])
        }
        const grant = await t.fetch(`/backups/download?grant=${marker}`, {
            method: 'GET',
        })
        expect(await grant.text()).not.toContain(marker)
    })
})
