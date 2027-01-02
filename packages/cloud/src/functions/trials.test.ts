import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { errorCode } from '../lib/errors'
import { homeEntitlement, type Plan } from '../lib/plans'
import { TRIAL_SECRET_HEADER } from '../lib/trials'
import { api, internal } from './_generated/api'
import schema from './schema'
import { MIRROR_RETRY_MS } from './trials'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef0123456789abcdef'
const OTHER_HOME = 'nemu_fedcba9876543210fedcba9876543210'
const OWNER = 'user_owner'
const CO_OWNER = 'user_co_owner'
const MEMBER = 'user_member'
const DAY = 24 * 60 * 60 * 1000
const TRIAL = 30 * DAY
const START = new Date('2027-01-05T12:00:00Z').getTime()
const AUTHORITY = 'https://production.convex.site'
const MIRROR = 'https://canary.convex.site'
const SECRET = 'trial-sync-secret'

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.stubEnv('PLANS_TRIALS', 'true')
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

async function seedHome(t: TestConvex, identityEpoch = 1) {
    await t.run(async (ctx) => {
        if (identityEpoch === 1) {
            await ctx.db.insert('controllers', {
                controllerId: HOME,
                publicKey: 'key',
                name: 'Home',
                registeredAt: Date.now(),
            })
        }
        for (const [accountId, role] of [
            [OWNER, 'owner'],
            [CO_OWNER, 'owner'],
            [MEMBER, 'member'],
        ] as const) {
            await ctx.db.insert('membershipRoutes', {
                controllerId: HOME,
                identityEpoch,
                membershipId: `${accountId}-${identityEpoch}`,
                accountId,
                state: 'active',
                role,
                sequence: 1,
                accessClientIds: [],
                signature: 'signature',
            })
        }
    })
}

const asHome = (t: TestConvex, identityEpoch = 1) =>
    t.withIdentity({
        subject: HOME,
        issuer: CONTROLLER_JWT_ISSUER,
        identityEpoch,
    })

async function start(t: TestConvex, accountId = OWNER, controllerId = HOME) {
    try {
        return await t
            .withIdentity({
                subject: accountId,
                issuer: 'https://clerk.nemu.test',
            })
            .action(api.plans.startTrial, { controllerId })
    } catch (error) {
        const code = errorCode(error)
        if (code === null) throw error
        return code
    }
}

const entitlement = async (t: TestConvex) =>
    await t.run(async (ctx) => await homeEntitlement(ctx, HOME))

const trials = async (t: TestConvex) =>
    await t.run(async (ctx) =>
        (await ctx.db.query('trials').collect()).map(
            ({ controllerId, startedAt, endsAt }) => ({
                controllerId,
                startedAt,
                endsAt,
            })
        )
    )

async function setPlan(t: TestConvex, plan: Plan, accountId = OWNER) {
    await t.mutation(internal.clerk.setAccountPlan, {
        accountId,
        plan,
        eventAt: Date.now(),
    })
}

async function postAsPeer(
    t: TestConvex,
    path: string,
    body: unknown,
    secret: string | null = SECRET
) {
    const response = await t.fetch(path, {
        method: 'POST',
        headers: secret === null ? {} : { [TRIAL_SECRET_HEADER]: secret },
        body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
}

function answerWith(respond: () => Response | Promise<Response>) {
    const calls: Array<{ url: string; secret: string | null; body: unknown }> =
        []
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
        calls.push({
            url: String(url),
            secret: new Headers(init.headers).get(TRIAL_SECRET_HEADER),
            body: JSON.parse(String(init.body)),
        })
        return await respond()
    })
    return calls
}

describe('A Home’s Trial', () => {
    test('gives the Home the Cloud Plan for exactly 30 days', async () => {
        const t = setup()
        await seedHome(t)
        expect((await entitlement(t)).plan).toBe('community')

        const started = await start(t)

        const [trial] = await trials(t)
        if (!trial || typeof started === 'string') throw new Error('no trial')
        expect(started).toEqual({ endsAt: trial.endsAt })
        expect(trial.endsAt - trial.startedAt).toBe(TRIAL)
        expect(await entitlement(t)).toEqual({
            plan: 'supporter',
            retention: 7,
            source: 'trial',
            payer: null,
        })

        vi.setSystemTime(trial.endsAt - 1)
        expect((await entitlement(t)).source).toBe('trial')
        vi.setSystemTime(trial.endsAt)
        expect(await entitlement(t)).toEqual({
            plan: 'community',
            retention: 0,
            source: null,
            payer: null,
        })
    })

    test('starts only for an active Owner', async () => {
        const t = setup()
        await seedHome(t)

        for (const account of [MEMBER, 'user_stranger']) {
            expect(await start(t, account), account).toBe('forbidden')
        }
        expect(await start(t, OWNER, OTHER_HOME)).toBe('forbidden')
        await expect(
            t.action(api.plans.startTrial, { controllerId: HOME })
        ).rejects.toThrow('Not authenticated')
        await expect(
            asHome(t).action(api.plans.startTrial, { controllerId: HOME })
        ).rejects.toThrow('Not authenticated')
        expect(await trials(t)).toEqual([])
    })

    test('does not start while Trials are off, and one already started carries on', async () => {
        const t = setup()
        await seedHome(t)

        for (const value of ['', 'false', '1', 'TRUE']) {
            vi.stubEnv('PLANS_TRIALS', value)
            expect(await start(t), value).toBe('trials_off')
        }
        expect(await trials(t)).toEqual([])

        vi.stubEnv('PLANS_TRIALS', 'true')
        await start(t)
        vi.stubEnv('PLANS_TRIALS', '')
        expect((await entitlement(t)).source).toBe('trial')
    })

    test('starting it again while it runs changes nothing, whoever asks', async () => {
        const t = setup()
        await seedHome(t)
        const first = await start(t)
        const before = await trials(t)

        vi.advanceTimersByTime(5 * DAY)
        expect(await start(t)).toEqual(first)
        expect(await start(t, CO_OWNER)).toEqual(first)

        expect(await trials(t)).toEqual(before)
    })

    test('two Owners starting at once get one Trial', async () => {
        const t = setup()
        await seedHome(t)

        const [one, two] = await Promise.all([start(t), start(t, CO_OWNER)])

        expect(one).toEqual(two)
        expect(await trials(t)).toHaveLength(1)
    })

    test('never starts a second time, for another Owner, after a restore or after the Home is deleted', async () => {
        const t = setup()
        await seedHome(t)
        await start(t)
        const before = await trials(t)
        vi.advanceTimersByTime(TRIAL)

        expect(await start(t)).toBe('trial_used')
        expect(await start(t, CO_OWNER)).toBe('trial_used')

        await seedHome(t, 2)
        expect(await start(t)).toBe('trial_used')

        const response = await asHome(t, 2).fetch('/controllers/deregister', {
            method: 'POST',
        })
        expect(response.status).toBe(200)
        await seedHome(t)
        expect(await start(t)).toBe('trial_used')
        expect((await entitlement(t)).plan).toBe('community')
        expect(await trials(t)).toEqual(before)
    })

    test('a Plan bought during it wins, and the Trial fills in if the Plan ends first', async () => {
        const t = setup()
        await seedHome(t)
        await start(t)

        await setPlan(t, 'supporter')
        expect(await entitlement(t)).toMatchObject({
            plan: 'supporter',
            source: 'plan',
        })
        await setPlan(t, 'whale')
        expect(await entitlement(t)).toMatchObject({
            plan: 'whale',
            source: 'plan',
        })

        vi.advanceTimersByTime(DAY)
        await setPlan(t, 'community')
        expect(await entitlement(t)).toMatchObject({
            plan: 'supporter',
            source: 'trial',
        })
    })

    test('once over, uploads stop before the sweep runs and its Cloud backups stay for 30 days', async () => {
        const t = setup()
        await seedHome(t)
        await start(t)
        const post = async (path: string, body: object = {}) => {
            const response = await asHome(t).fetch(path, {
                method: 'POST',
                body: JSON.stringify(body),
            })
            return { status: response.status, body: await response.json() }
        }
        expect((await post('/backups/opt-in', { on: true })).status).toBe(200)
        await t.run(async (ctx) => {
            await ctx.db.insert('cloudBackups', {
                controllerId: HOME,
                createdAt: Date.now(),
                bytes: 3,
                platformVersion: '2027.1.0',
                keyGeneration: 1,
                storageId: await ctx.storage.store(new Blob(['abc'])),
            })
        })
        const kept = async () =>
            await t.run(
                async (ctx) =>
                    (await ctx.db.query('cloudBackups').collect()).length
            )
        const [trial] = await trials(t)
        if (!trial) throw new Error('no trial')

        vi.setSystemTime(trial.endsAt)
        expect(await post('/backups/upload-url')).toEqual({
            status: 403,
            body: { error: 'not_entitled' },
        })
        await t.mutation(internal.cloudBackups.sweep, {})
        const status = await post('/backups/status')
        expect(status.body).toMatchObject({ plan: 'community', backups: 1 })
        expect(status.body.deleteAt - status.body.lapsedAt).toBe(30 * DAY)

        vi.setSystemTime(status.body.deleteAt - 1_000)
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await kept()).toBe(1)
        vi.setSystemTime(status.body.deleteAt)
        await t.mutation(internal.cloudBackups.sweep, {})
        expect(await kept()).toBe(0)
    })

    test('starts the grace as it ends, without waiting for the sweep', async () => {
        const t = setup()
        await seedHome(t)
        await start(t)
        await asHome(t).fetch('/backups/opt-in', {
            method: 'POST',
            body: JSON.stringify({ on: true }),
        })
        const before = await trials(t)
        const expire = async () => {
            await t.mutation(internal.trials.expire, { controllerId: HOME })
            return await t.run(
                async (ctx) =>
                    (await ctx.db.query('cloudBackupHomes').first())
                        ?.lapsedAt ?? null
            )
        }

        vi.setSystemTime(START + TRIAL - 1_000)
        expect(await expire()).toBeNull()
        vi.setSystemTime(START + TRIAL + 1_000)
        expect(await expire()).not.toBeNull()
        expect(await trials(t)).toEqual(before)
        await t.mutation(internal.trials.expire, { controllerId: OTHER_HOME })
        expect(await trials(t)).toEqual(before)
    })

    test('ends the grace of a Home whose Plan had lapsed', async () => {
        const t = setup()
        await seedHome(t)
        await setPlan(t, 'supporter')
        await asHome(t).fetch('/backups/opt-in', {
            method: 'POST',
            body: JSON.stringify({ on: true }),
        })
        await setPlan(t, 'community')
        const lapsedAt = async () =>
            await t.run(
                async (ctx) =>
                    (await ctx.db.query('cloudBackupHomes').first())
                        ?.lapsedAt ?? null
            )
        expect(await lapsedAt()).not.toBeNull()

        await start(t)

        expect(await lapsedAt()).toBeNull()
    })
})

describe('The Canary deployment', () => {
    beforeEach(() => {
        vi.stubEnv('TRIAL_AUTHORITY_URL', AUTHORITY)
        vi.stubEnv('TRIAL_SYNC_SECRET', SECRET)
    })

    const answer = (startedAt: number) => () =>
        Response.json({
            controllerId: HOME,
            startedAt,
            endsAt: startedAt + TRIAL,
        })

    test('keeps the Trial production answers with', async () => {
        const t = setup()
        await seedHome(t)
        const calls = answerWith(answer(START - 10 * DAY))

        expect(await start(t)).toEqual({ endsAt: START + 20 * DAY })

        expect(calls).toEqual([
            {
                url: `${AUTHORITY}/trials/claim`,
                secret: SECRET,
                body: { controllerId: HOME },
            },
        ])
        expect(await trials(t)).toEqual([
            {
                controllerId: HOME,
                startedAt: START - 10 * DAY,
                endsAt: START + 20 * DAY,
            },
        ])
        expect((await entitlement(t)).source).toBe('trial')
    })

    test('gives no second Trial to a Home that used its own on Stable', async () => {
        const t = setup()
        await seedHome(t)
        answerWith(answer(START - 31 * DAY))

        expect(await start(t)).toBe('trial_used')
        expect((await entitlement(t)).plan).toBe('community')
        expect(await trials(t)).toHaveLength(1)
    })

    test.each([
        ['production is unreachable', () => Promise.reject(new Error('down'))],
        ['production refuses', () => new Response(null, { status: 503 })],
        ['the answer is not JSON', () => new Response('<html>')],
        ['the answer is not a Trial', () => Response.json({ ok: true })],
        [
            'the answer is another Home’s Trial',
            () =>
                Response.json({
                    controllerId: OTHER_HOME,
                    startedAt: START,
                    endsAt: START + TRIAL,
                }),
        ],
    ])('starts nothing when %s', async (_, respond) => {
        const t = setup()
        await seedHome(t)
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        answerWith(respond)

        expect(await start(t)).toBe('trial_unavailable')

        expect(await trials(t)).toEqual([])
        expect(log).toHaveBeenCalledOnce()
        expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET)
        expect(JSON.stringify(log.mock.calls)).not.toContain(HOME)
    })

    test('starts nothing and sends nothing without the secret', async () => {
        const t = setup()
        await seedHome(t)
        vi.stubEnv('TRIAL_SYNC_SECRET', '')
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const calls = answerWith(answer(START))

        expect(await start(t)).toBe('trial_unavailable')
        expect(calls).toEqual([])
    })

    test('asks nothing of production for someone who may not start it', async () => {
        const t = setup()
        await seedHome(t)
        const calls = answerWith(answer(START))

        expect(await start(t, MEMBER)).toBe('forbidden')
        vi.stubEnv('PLANS_TRIALS', '')
        expect(await start(t)).toBe('trials_off')
        expect(calls).toEqual([])
    })

    test('keeps a Trial production pushes, over its own copy, and only with the secret', async () => {
        const t = setup()
        const trial = {
            controllerId: HOME,
            startedAt: START,
            endsAt: START + TRIAL,
        }

        for (const secret of [null, '', 'wrong', `${SECRET}x`]) {
            expect(
                await postAsPeer(t, '/trials/record', trial, secret)
            ).toEqual({ status: 401, body: { error: 'unauthorized' } })
        }
        for (const body of [
            {},
            [],
            { ...trial, controllerId: 'x' },
            { ...trial, endsAt: START },
            { ...trial, startedAt: 'now' },
        ]) {
            expect(await postAsPeer(t, '/trials/record', body)).toEqual({
                status: 400,
                body: { error: 'malformed' },
            })
        }
        expect(await trials(t)).toEqual([])

        for (let i = 0; i < 2; i++) {
            expect(await postAsPeer(t, '/trials/record', trial)).toEqual({
                status: 200,
                body: { ok: true },
            })
        }
        expect(await trials(t)).toEqual([trial])

        const earlier = {
            ...trial,
            startedAt: START - DAY,
            endsAt: START + 29 * DAY,
        }
        await postAsPeer(t, '/trials/record', earlier)
        expect(await trials(t)).toEqual([earlier])
    })

    test('hands out no Trials of its own', async () => {
        const t = setup()
        expect(
            await postAsPeer(t, '/trials/claim', { controllerId: HOME })
        ).toEqual({ status: 503, body: { error: 'not_configured' } })
        expect(await trials(t)).toEqual([])
    })
})

describe('The production deployment', () => {
    beforeEach(() => {
        vi.stubEnv('TRIAL_SYNC_SECRET', SECRET)
    })

    const runScheduled = async (t: TestConvex) =>
        await t.finishAllScheduledFunctions(vi.runAllTimers)

    test('starts a Trial with no mirror configured, and calls nobody', async () => {
        const t = setup()
        await seedHome(t)
        const calls = answerWith(() => Response.json({ ok: true }))

        expect(await start(t)).toEqual({ endsAt: expect.any(Number) })
        await runScheduled(t)

        expect(calls).toEqual([])
    })

    test('answers a claim with the one Trial a Home has', async () => {
        const t = setup()
        const first = await postAsPeer(t, '/trials/claim', {
            controllerId: HOME,
        })
        expect(first.status).toBe(200)
        expect(first.body.endsAt - first.body.startedAt).toBe(TRIAL)

        vi.advanceTimersByTime(40 * DAY)
        expect(
            await postAsPeer(t, '/trials/claim', { controllerId: HOME })
        ).toEqual(first)
        expect(await trials(t)).toEqual([first.body])
    })

    test('refuses a claim without the secret, without a Controller ID or when unconfigured', async () => {
        const t = setup()
        for (const secret of [null, 'wrong']) {
            expect(
                await postAsPeer(
                    t,
                    '/trials/claim',
                    { controllerId: HOME },
                    secret
                )
            ).toEqual({ status: 401, body: { error: 'unauthorized' } })
        }
        expect(
            await postAsPeer(t, '/trials/claim', { controllerId: 'home' })
        ).toEqual({ status: 400, body: { error: 'malformed' } })

        vi.stubEnv('TRIAL_SYNC_SECRET', '')
        for (const secret of [null, '', SECRET]) {
            expect(
                await postAsPeer(
                    t,
                    '/trials/claim',
                    { controllerId: HOME },
                    secret
                )
            ).toEqual({ status: 503, body: { error: 'not_configured' } })
        }
        expect(await trials(t)).toEqual([])
    })

    test('takes no Trial from its mirror', async () => {
        const t = setup()
        expect(
            await postAsPeer(t, '/trials/record', {
                controllerId: HOME,
                startedAt: START,
                endsAt: START + TRIAL,
            })
        ).toEqual({ status: 503, body: { error: 'not_configured' } })
        expect(await trials(t)).toEqual([])
    })

    test('pushes a new Trial to the mirror once, and retries until it lands', async () => {
        const t = setup()
        await seedHome(t)
        vi.stubEnv('TRIAL_MIRROR_URL', MIRROR)
        vi.spyOn(console, 'error').mockImplementation(() => {})
        let failures = 2
        const calls = answerWith(() =>
            failures-- > 0
                ? new Response(null, { status: 502 })
                : Response.json({ ok: true })
        )

        await start(t)
        await start(t)
        await runScheduled(t)

        const [trial] = await trials(t)
        expect(calls).toEqual(
            Array.from({ length: 3 }, () => ({
                url: `${MIRROR}/trials/record`,
                secret: SECRET,
                body: trial,
            }))
        )
    })

    test('a mirror that stays down is given up on and never holds up the Trial', async () => {
        const t = setup()
        await seedHome(t)
        vi.stubEnv('TRIAL_MIRROR_URL', MIRROR)
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const calls = answerWith(() => Promise.reject(new Error('down')))

        expect(await start(t)).toEqual({ endsAt: expect.any(Number) })
        await runScheduled(t)

        expect(calls).toHaveLength(MIRROR_RETRY_MS.length + 1)
        expect(await trials(t)).toHaveLength(1)
    })
})
