import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import type { Plan } from '../lib/plans'
import { RELAY_SAMPLE_ONE_IN } from '../lib/usage'
import { RATE_TABLES } from '../lib/usageRates'
import { usageUsd } from '../lib/usageReport'
import { api, internal } from './_generated/api'
import schema from './schema'
import * as usageFunctions from './usage'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef'
const OTHER = 'nemu_fedcba9876543210'
const OWNER = 'user_owner'
const PHONE = 'phone'
const DAY = 24 * 60 * 60 * 1000
const START = new Date('2027-01-05T12:00:00Z').getTime()

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.stubEnv('CONVEX_SITE_URL', 'https://nemu-test.convex.site')
    vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

const owner = (t: TestConvex, accountId = OWNER) =>
    t.withIdentity({ subject: accountId, issuer: 'https://clerk.nemu.test' })

const controller = (t: TestConvex, controllerId = HOME) =>
    t.withIdentity({ subject: controllerId, issuer: CONTROLLER_JWT_ISSUER })

async function addHome(t: TestConvex, controllerId = HOME, accountId = OWNER) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: `key-${controllerId}`,
            name: 'Home',
            registeredAt: START,
        })
        await ctx.db.insert('membershipRoutes', {
            controllerId,
            identityEpoch: 1,
            membershipId: 'membership',
            accountId,
            state: 'active',
            role: 'owner',
            sequence: 1,
            accessClientIds: [PHONE],
            signature: 'signature',
        })
    })
}

async function setPlan(t: TestConvex, plan: Plan, accountId = OWNER) {
    vi.advanceTimersByTime(1)
    await t.mutation(internal.clerk.setAccountPlan, {
        accountId,
        plan,
        eventAt: Date.now(),
    })
}

async function startTrial(t: TestConvex, controllerId = HOME) {
    const startedAt = Date.now()
    await t.run(async (ctx) => {
        await ctx.db.insert('trials', {
            controllerId,
            startedAt,
            endsAt: startedAt + 30 * DAY,
        })
    })
}

const send = (t: TestConvex, requestId: string) =>
    owner(t).mutation(api.relay.send, {
        sealed: {
            header: {
                controllerId: HOME,
                identityEpoch: 1,
                accessClientId: PHONE,
                requestId,
                counter: 1,
                expiresAt: Date.now() + 20_000,
            },
            enc: 'e'.repeat(10),
            ciphertext: 'c'.repeat(80),
            signature: 's'.repeat(10),
        },
    })

async function answer(t: TestConvex, requestId: string, counter?: number) {
    const id = await controller(t).mutation(api.relay.respondAsController, {
        sealed: {
            header: {
                controllerId: HOME,
                identityEpoch: 1,
                accessClientId: PHONE,
                requestId,
                ...(counter === undefined ? {} : { counter }),
            },
            ciphertext: 'c'.repeat(190),
            signature: 's'.repeat(10),
        },
    })
    if (!id) throw new Error('nothing stored')
    return id
}

const acknowledge = (t: TestConvex, messageIds: string[], reads?: number) =>
    owner(t).mutation(api.relay.acknowledge, {
        messageIds,
        ...(reads === undefined ? {} : { reads }),
    })

const rows = (t: TestConvex) =>
    t.run((ctx) => ctx.db.query('homeUsage').collect())

type ReportArgs = {
    month?: string
    rates?: string
    payments?: { count: number; grossUsd: number }
}

const report = (t: TestConvex, args: ReportArgs = {}) =>
    t.query(internal.usage.report, { month: '2027-01', ...args })

const pass = (t: TestConvex) => t.finishAllScheduledFunctions(vi.runAllTimers)

async function measureDay(t: TestConvex, at: number) {
    vi.setSystemTime(at)
    await t.mutation(internal.usage.measureDay, {})
    await t.finishInProgressScheduledFunctions()
}

async function storeBackup(t: TestConvex, bytes: number, controllerId = HOME) {
    return await t.run(async (ctx) =>
        ctx.db.insert('cloudBackups', {
            controllerId,
            createdAt: Date.now(),
            bytes,
            platformVersion: '2027.1.0',
            keyGeneration: 1,
            storageId: await ctx.storage.store(new Blob(['archive'])),
        })
    )
}

describe('Counting Relay use', () => {
    test('a sampled step counts for the steps around it', async () => {
        const t = setup()
        await addHome(t)
        await send(t, 'one')
        const response = await answer(t, 'one')
        const push = await answer(t, 'watch', 1)
        await acknowledge(t, [response, push], 7)

        expect(await rows(t)).toMatchObject([
            {
                controllerId: HOME,
                month: '2027-01',
                coverage: 'free',
                relayRequests: RELAY_SAMPLE_ONE_IN,
                relayRequestBytes: 100 * RELAY_SAMPLE_ONE_IN,
                relayResponses: RELAY_SAMPLE_ONE_IN,
                relayResponseBytes: 200 * RELAY_SAMPLE_ONE_IN,
                relayPushes: RELAY_SAMPLE_ONE_IN,
                relayPushBytes: 200 * RELAY_SAMPLE_ONE_IN,
                relayAcknowledgements: RELAY_SAMPLE_ONE_IN,
                relayReads: 7 * RELAY_SAMPLE_ONE_IN,
                relayAcknowledgementsWithoutReads: 0,
            },
        ])
    })

    test('a step outside the sample writes nothing', async () => {
        vi.mocked(Math.random).mockReturnValue(1 / RELAY_SAMPLE_ONE_IN)
        const t = setup()
        await addHome(t)
        await send(t, 'one')
        await acknowledge(t, [await answer(t, 'one')], 1)

        expect(await rows(t)).toEqual([])
    })

    test('reading responses writes nothing, however often it happens', async () => {
        const t = setup()
        await addHome(t)
        const read = async () =>
            await owner(t).query(api.relay.responses, {
                controllerId: HOME,
                accessClientId: PHONE,
                requestIds: ['one'],
            })
        for (let poll = 0; poll < 50; poll++) await read()
        expect(await rows(t)).toEqual([])
    })

    test('an acknowledgement without a believable read count is marked, not guessed', async () => {
        const t = setup()
        await addHome(t)
        for (const reads of [undefined, -1, 0.5, 1e9]) {
            await acknowledge(t, [await answer(t, 'one')], reads)
        }
        expect(await rows(t)).toMatchObject([
            {
                relayReads: 0,
                relayAcknowledgements: 4 * RELAY_SAMPLE_ONE_IN,
                relayAcknowledgementsWithoutReads: 4 * RELAY_SAMPLE_ONE_IN,
            },
        ])
    })

    test('a refused request counts nowhere', async () => {
        vi.stubEnv('PLANS_ENFORCE_RELAY', 'true')
        const t = setup()
        await addHome(t)
        await expect(send(t, 'one')).rejects.toThrow('relay_plan_required')
        expect(await rows(t)).toEqual([])
    })

    test('each coverage of a Home in a month is counted apart', async () => {
        const t = setup()
        await addHome(t)
        await send(t, 'free')
        await startTrial(t)
        await send(t, 'trial')
        await setPlan(t, 'whale')
        await send(t, 'paid')
        vi.setSystemTime(START + 31 * DAY)
        await send(t, 'next-month')

        expect(
            (await rows(t)).map(({ month, coverage }) => [month, coverage])
        ).toEqual([
            ['2027-01', 'free'],
            ['2027-01', 'trial'],
            ['2027-01', 'paid'],
            ['2027-02', 'paid'],
        ])
    })
})

describe('Counting Cloud backups', () => {
    test('uploads, offered downloads and downloads are counted exactly', async () => {
        vi.mocked(Math.random).mockReturnValue(0.99)
        const t = setup()
        await addHome(t)
        await setPlan(t, 'supporter')
        const post = (path: string, body: object) =>
            controller(t).fetch(path, {
                method: 'POST',
                body: JSON.stringify(body),
            })
        await post('/backups/opt-in', { on: true })
        const archive = new Blob(['sealed archive'])
        const digest = await crypto.subtle.digest(
            'SHA-256',
            await archive.arrayBuffer()
        )
        const body = {
            storageId: await t.run((ctx) => ctx.storage.store(archive)),
            sha256: btoa(String.fromCharCode(...new Uint8Array(digest))),
            createdAt: Date.now(),
            bytes: archive.size,
            platformVersion: '2027.1.0',
            keyGeneration: 1,
        }
        await post('/backups/record', body)
        await post('/backups/record', body)
        const { backups } = await owner(t).query(api.cloudBackups.listForHome, {
            controllerId: HOME,
        })
        const [backup] = backups
        if (!backup) throw new Error('no backup')
        const offer = () =>
            owner(t).mutation(api.cloudBackups.downloadGrant, {
                backupId: backup.backupId,
            })
        await offer()
        const { url } = await offer()
        const { pathname, search } = new URL(url)
        for (const status of [302, 404]) {
            const got = await t.fetch(pathname + search, { method: 'GET' })
            expect(got.status).toBe(status)
        }

        expect(await rows(t)).toMatchObject([
            {
                coverage: 'paid',
                backupUploads: 1,
                backupUploadBytes: archive.size,
                backupDownloadsOffered: 2,
                backupDownloads: 1,
                backupDownloadBytes: archive.size,
            },
        ])
    })
})

describe('The daily measurement', () => {
    test('adds a day and the stored bytes for every Home, once a day', async () => {
        const t = setup()
        await addHome(t)
        await addHome(t, OTHER, 'user_other')
        await storeBackup(t, 1000)
        await storeBackup(t, 500)

        await measureDay(t, START)
        await measureDay(t, START + 60_000)
        await measureDay(t, START + DAY)

        expect(await rows(t)).toMatchObject([
            { controllerId: HOME, homeDays: 2, backupByteDays: 3000 },
            { controllerId: OTHER, homeDays: 2, backupByteDays: 0 },
        ])
        expect(
            await t.run((ctx) => ctx.db.query('usageMonths').collect())
        ).toMatchObject([{ month: '2027-01', daysMeasured: [5, 6] }])
    })

    test('reaches every Home when there are more than fit in one batch', async () => {
        const t = setup()
        for (let n = 0; n < 120; n++) await addHome(t, `home-${n}`, `user-${n}`)
        await t.mutation(internal.usage.measureDay, {})
        await pass(t)

        const measured = await rows(t)
        expect(measured).toHaveLength(120)
        expect(measured.every((row) => row.homeDays === 1)).toBe(true)
    })

    test('deletes what is older than 13 months', async () => {
        const t = setup()
        await addHome(t)
        for (const at of [
            '2027-01-31T12:00:00Z',
            '2027-02-01T12:00:00Z',
            '2028-03-31T12:00:00Z',
        ]) {
            await measureDay(t, new Date(at).getTime())
        }
        await pass(t)

        for (const table of ['homeUsage', 'usageMonths'] as const) {
            const kept = await t.run((ctx) => ctx.db.query(table).collect())
            expect(
                kept.map(({ month }) => month),
                table
            ).toEqual(['2027-02', '2028-03'])
        }
    })
})

describe('Deleting a Home', () => {
    test('deletes its usage, and a late reply or download can’t bring it back', async () => {
        const t = setup()
        await addHome(t)
        await addHome(t, OTHER, 'user_other')
        await measureDay(t, START)
        const message = await answer(t, 'one')
        const backupId = await storeBackup(t, 10)
        await controller(t).fetch('/controllers/deregister', { method: 'POST' })

        await expect(answer(t, 'late')).rejects.toThrow()
        await acknowledge(t, [message], 1)
        await expect(
            owner(t).mutation(api.cloudBackups.downloadGrant, { backupId })
        ).rejects.toThrow('forbidden')
        await measureDay(t, START + DAY)

        expect((await rows(t)).map(({ controllerId }) => controllerId)).toEqual(
            [OTHER]
        )
    })
})

const NO_USAGE = {
    relayRequests: 0,
    relayRequestBytes: 0,
    relayResponses: 0,
    relayResponseBytes: 0,
    relayPushes: 0,
    relayPushBytes: 0,
    relayReads: 0,
    relayAcknowledgements: 0,
    relayAcknowledgementsWithoutReads: 0,
    backupUploads: 0,
    backupUploadBytes: 0,
    backupDownloadsOffered: 0,
    backupDownloads: 0,
    backupDownloadBytes: 0,
    backupByteDays: 0,
    homeDays: 31,
}

describe('The usage report', () => {
    const MILLION = 1_000_000
    const GB = 1_000_000_000
    const [RATES] = RATE_TABLES

    async function seed(
        t: TestConvex,
        coverage: 'free' | 'trial' | 'paid',
        reads: number[]
    ) {
        await t.run(async (ctx) => {
            for (const [n, relayReads] of reads.entries()) {
                await ctx.db.insert('homeUsage', {
                    controllerId: `${coverage}-${n}`,
                    month: '2027-01',
                    coverage,
                    ...NO_USAGE,
                    relayReads,
                })
            }
        })
    }

    async function allOfJanuary(t: TestConvex) {
        await t.run(async (ctx) => {
            await ctx.db.insert('usageMonths', {
                month: '2027-01',
                daysMeasured: Array.from({ length: 31 }, (_, day) => day + 1),
            })
        })
        vi.setSystemTime(new Date('2027-02-03T12:00:00Z'))
    }

    test('prices each kind of use at the published rates', () => {
        const usd = (usage: Partial<typeof NO_USAGE>) =>
            usageUsd({ ...NO_USAGE, ...usage }, '2027-01', RATES)

        expect(usd({}).total).toBe(0)
        expect(usd({ relayReads: MILLION }).relay).toBeCloseTo(2 + 0.18, 6)
        expect(usd({ relayRequests: MILLION }).relay).toBeCloseTo(4 + 1.26, 6)
        expect(usd({ relayResponses: MILLION }).relay).toBeCloseTo(4 + 0.58, 6)
        expect(usd({ relayPushes: MILLION }).relay).toBeCloseTo(2 + 0.7, 6)
        expect(usd({ relayAcknowledgements: MILLION }).relay).toBeCloseTo(
            2 + 0.3,
            6
        )
        expect(usd({ relayPushBytes: GB }).relay).toBeCloseTo(0.8 + 0.12, 6)
        expect(usd({ backupDownloadBytes: GB }).backups).toBeCloseTo(0.12, 6)
        expect(usd({ backupByteDays: 31 * GB }).backups).toBeCloseTo(0.03, 6)
        expect(usd({ backupUploads: MILLION }).backups).toBeCloseTo(6 + 1.74, 6)
    })

    test('gives the average, median and 90th percentile of each coverage on its own', async () => {
        const t = setup()
        await seed(
            t,
            'paid',
            [1, 2, 3, 4, 5, 6, 7, 8, 9, 100].map((n) => n * MILLION)
        )
        await seed(t, 'free', [MILLION, 3 * MILLION])
        await allOfJanuary(t)
        const { classes, homes } = await report(t)

        expect(classes.paid).toMatchObject({
            homes: 10,
            usd: {
                total: 316.1,
                average: 31.61,
                median: 11.99,
                p90: 19.62,
            },
        })
        expect(classes.free.usd).toEqual({
            total: 8.72,
            average: 4.36,
            median: 4.36,
            p90: 6.54,
        })
        expect(classes.trial).toMatchObject({
            homes: 0,
            usd: { total: 0, average: null, median: null, p90: null },
        })
        expect(homes[0]).toMatchObject({
            controllerId: 'paid-9',
            coverage: 'paid',
            days: 31,
            usd: { total: 218, relay: 218, backups: 0 },
        })
    })

    test('spreads fixed costs and payment fees over the paying Homes', async () => {
        const t = setup()
        await seed(t, 'paid', [0, 0])
        await seed(t, 'free', [MILLION])
        await allOfJanuary(t)
        const { perPayingHomeUsd, gaps } = await report(t, {
            payments: { count: 2, grossUsd: 18.5 },
        })

        expect(gaps).toEqual([])
        expect(perPayingHomeUsd).toEqual({
            usage: 0,
            fixed: 22.5,
            paymentFees: 0.9625,
            total: 23.4625,
        })
    })

    test('names what it does not know and leaves those totals empty', async () => {
        const t = setup()
        await addHome(t)
        await measureDay(t, START)
        await acknowledge(t, [await answer(t, 'one')], 1)
        await acknowledge(t, [await answer(t, 'two')])
        vi.setSystemTime(START + 2 * DAY)

        const { gaps, homes, perPayingHomeUsd } = await report(t)
        expect(gaps).toEqual([
            { gap: 'unfinished_month' },
            { gap: 'days_not_measured', days: [1, 2, 3, 4, 6, 7] },
            {
                gap: 'reads_not_reported',
                homes: 1,
                shareOfAcknowledgements: 0.5,
            },
            { gap: 'payments_not_given' },
        ])
        expect(homes).toMatchObject([{ readsNotReported: true }])
        expect(perPayingHomeUsd).toEqual({
            usage: null,
            fixed: null,
            paymentFees: null,
            total: null,
        })
    })

    test('a month nobody measured is all gap', async () => {
        const t = setup()
        const { gaps, homes } = await report(t, { month: '2026-02' })
        expect(homes).toEqual([])
        expect(gaps[0]).toEqual({
            gap: 'days_not_measured',
            days: Array.from({ length: 28 }, (_, day) => day + 1),
        })
    })

    test('names its rate table, and refuses an unknown one or a bad month', async () => {
        const t = setup()
        expect((await report(t)).rates).toBe(RATES.version)
        await expect(report(t, { rates: 'never' })).rejects.toThrow('never')
        await expect(report(t, { month: '2027-13' })).rejects.toThrow('month')
    })

    test('no function of the module is public', () => {
        const exported = Object.entries(usageFunctions)
        expect(exported.map(([name]) => name).sort()).toEqual([
            'measureDay',
            'prune',
            'report',
        ])
        for (const [name, fn] of exported) {
            expect(Object.keys(fn), name).toContain('isInternal')
            expect(Object.keys(fn), name).not.toContain('isPublic')
        }
    })
})
