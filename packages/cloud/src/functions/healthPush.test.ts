import rateLimiter from '@convex-dev/rate-limiter/test'
import {
    ed25519PublicKey,
    ed25519Signer,
    type MembershipProjection,
    signMembershipProjection,
} from '@nemu/protocol/relay-crypto'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { HEALTH_ALERT_LIMIT } from '../lib/healthPush'
import type { Plan } from '../lib/plans'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const HOME = 'nemu_0123456789abcdef'
const OTHER_HOME = 'nemu_fedcba9876543210'
const OWNER = 'user_owner'
const SECOND_OWNER = 'user_second_owner'
const MEMBER = 'user_member'
const HOME_NAME = 'Lighthouse Cottage'
const DEVICE_NAME = 'Bedroom lamp'
const METRIC = '93.7'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

const controllerSecret = new Uint8Array(32).fill(7)

const phoneOf = (accountId: string) => `phone-of-${accountId}`
const tokenOf = (accountId: string) => `ExponentPushToken[${accountId}]`

type Push = { to: string; title: string; body: string; data: object }
type Answer = { status: string; id?: string; details?: { error: string } }

let sent: Push[]
let receiptsAsked: string[][]
let payloads: string[]
let answerPush: (push: Push) => Answer
let receipts: Record<string, Answer>
let failures: Array<number | 'offline'>

function fakeExpo(url: string | URL | Request, init?: RequestInit) {
    const payload = String(init?.body)
    payloads.push(payload)
    const failure = failures.shift()
    if (failure === 'offline') throw new TypeError('fetch failed')
    if (failure) return new Response('{}', { status: failure })
    if (String(url).endsWith('/getReceipts')) {
        const { ids } = JSON.parse(payload) as { ids: string[] }
        receiptsAsked.push(ids)
        return Response.json({ data: receipts })
    }
    const pushes = JSON.parse(payload) as Push[]
    sent.push(...pushes)
    return Response.json({ data: pushes.map(answerPush) })
}

beforeEach(() => {
    vi.useFakeTimers()
    sent = []
    receiptsAsked = []
    payloads = []
    receipts = {}
    failures = []
    answerPush = (push) => ({ status: 'ok', id: `ticket-${push.to}` })
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => fakeExpo(url, init))
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

const as = (t: TestConvex, accountId: string) =>
    t.withIdentity({
        subject: accountId,
        issuer: 'https://clerk.nemu.test',
    })

const asController = (t: TestConvex, controllerId = HOME, identityEpoch = 1) =>
    t.withIdentity({
        subject: controllerId,
        issuer: CONTROLLER_JWT_ISSUER,
        identityEpoch,
    })

async function addHome(
    t: TestConvex,
    controllerId = HOME,
    { trial = true } = {}
) {
    const startedAt = Date.now()
    await t.run(async (ctx) => {
        if (trial) {
            await ctx.db.insert('trials', {
                controllerId,
                startedAt,
                endsAt: startedAt + 30 * DAY,
            })
        }
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: btoa(
                String.fromCharCode(...ed25519PublicKey(controllerSecret))
            ),
            name: HOME_NAME,
            registeredAt: Date.now(),
        })
    })
}

async function publish(
    t: TestConvex,
    accountId: string,
    overrides: Partial<MembershipProjection> = {}
) {
    const controllerId = overrides.controllerId ?? HOME
    const signed = await signMembershipProjection(
        {
            controllerId,
            identityEpoch: 1,
            membershipId: `membership-${accountId}`,
            accountId,
            state: 'active',
            role: 'owner',
            sequence: 1,
            accessClientIds: [phoneOf(accountId)],
            ...overrides,
        },
        ed25519Signer(controllerSecret)
    )
    const response = await asController(
        t,
        controllerId,
        overrides.identityEpoch
    ).fetch('/membership/publish', {
        method: 'POST',
        body: JSON.stringify({ signed }),
    })
    expect(await response.json()).toEqual({ outcome: 'stored' })
}

async function optIn(
    t: TestConvex,
    accountId: string,
    overrides: Partial<{
        controllerId: string
        accessClientId: string
        expoPushToken: string
    }> = {}
) {
    await as(t, accountId).mutation(api.healthPush.register, {
        controllerId: HOME,
        accessClientId: phoneOf(accountId),
        expoPushToken: tokenOf(accountId),
        ...overrides,
    })
}

async function setPlan(t: TestConvex, accountId: string, plan: Plan) {
    vi.advanceTimersByTime(1)
    await t.mutation(internal.plans.setAccountPlan, {
        accountId,
        plan,
        eventAt: Date.now(),
    })
}

async function homeWithOptedInOwner(options?: { trial: boolean }) {
    const t = setup()
    await addHome(t, HOME, options)
    await publish(t, OWNER)
    await optIn(t, OWNER)
    return t
}

async function report(
    t: TestConvex,
    body: unknown = { alertType: 'health_critical' },
    controllerId = HOME,
    identityEpoch = 1
) {
    const response = await asController(t, controllerId, identityEpoch).fetch(
        '/controllers/health-alert',
        { method: 'POST', body: JSON.stringify(body) }
    )
    return response.status
}

async function pass(t: TestConvex, ms: number) {
    vi.advanceTimersByTime(ms)
    await t.finishInProgressScheduledFunctions()
}

const rows = (t: TestConvex) =>
    t.run((ctx) => ctx.db.query('healthPushTokens').collect())

const optedIn = async (t: TestConvex) =>
    (await rows(t)).map((row) => row.accountId).sort()

describe('Opting in to health alerts', () => {
    test('an Owner’s phone is registered once however often it asks', async () => {
        const t = await homeWithOptedInOwner()
        await optIn(t, OWNER, { expoPushToken: 'ExponentPushToken[renewed]' })

        expect(await rows(t)).toMatchObject([
            {
                accountId: OWNER,
                controllerId: HOME,
                accessClientId: phoneOf(OWNER),
                expoPushToken: 'ExponentPushToken[renewed]',
            },
        ])
        expect(await as(t, OWNER).query(api.healthPush.mine, {})).toMatchObject(
            [{ controllerId: HOME, accessClientId: phoneOf(OWNER) }]
        )
        expect(await as(t, MEMBER).query(api.healthPush.mine, {})).toEqual([])
    })

    test('only an Owner can, and only for their own Access Client', async () => {
        const t = setup()
        await addHome(t)
        await publish(t, OWNER)
        await publish(t, MEMBER, { role: 'member' })

        await expect(optIn(t, MEMBER)).rejects.toThrow('forbidden')
        await expect(
            optIn(t, MEMBER, { accessClientId: phoneOf(OWNER) })
        ).rejects.toThrow('forbidden')
        await expect(
            optIn(t, OWNER, { accessClientId: 'someone-else' })
        ).rejects.toThrow('forbidden')
        await expect(
            optIn(t, OWNER, { controllerId: OTHER_HOME })
        ).rejects.toThrow('forbidden')
        await expect(
            optIn(t, OWNER, { expoPushToken: HOME_NAME })
        ).rejects.toThrow('malformed')
        expect(await rows(t)).toEqual([])
    })

    test('a phone that changes Account stops getting the last Account’s alerts', async () => {
        const t = await homeWithOptedInOwner()
        await publish(t, SECOND_OWNER)
        await optIn(t, SECOND_OWNER, { expoPushToken: tokenOf(OWNER) })

        expect(await optedIn(t)).toEqual([SECOND_OWNER])
    })

    test('one phone can follow two Homes', async () => {
        const t = await homeWithOptedInOwner()
        await addHome(t, OTHER_HOME)
        await publish(t, OWNER, { controllerId: OTHER_HOME })
        await optIn(t, OWNER, { controllerId: OTHER_HOME })

        expect((await rows(t)).map((row) => row.controllerId)).toEqual([
            HOME,
            OTHER_HOME,
        ])
    })

    test('opting out removes only the caller’s phone', async () => {
        const t = await homeWithOptedInOwner()
        await publish(t, SECOND_OWNER)
        await optIn(t, SECOND_OWNER)
        const phone = { controllerId: HOME, accessClientId: phoneOf(OWNER) }

        await as(t, SECOND_OWNER).mutation(api.healthPush.unregister, phone)
        expect(await optedIn(t)).toEqual([OWNER, SECOND_OWNER])
        await as(t, OWNER).mutation(api.healthPush.unregister, phone)
        expect(await optedIn(t)).toEqual([SECOND_OWNER])
    })
})

describe('A health alert', () => {
    test('reaches every opted-in Owner once and nobody else', async () => {
        const t = await homeWithOptedInOwner()
        await publish(t, SECOND_OWNER)
        await optIn(t, SECOND_OWNER)
        await publish(t, 'user_quiet_owner')
        await publish(t, MEMBER, { role: 'member' })
        await addHome(t, OTHER_HOME)
        await publish(t, 'user_elsewhere', { controllerId: OTHER_HOME })
        await optIn(t, 'user_elsewhere', { controllerId: OTHER_HOME })

        expect(await report(t)).toBe(200)
        await pass(t, 1)

        expect(sent.map((push) => push.to).sort()).toEqual([
            tokenOf(OWNER),
            tokenOf(SECOND_OWNER),
        ])
    })

    test.each([
        ['health_warning', 'Controller needs attention'],
        ['health_critical', 'Controller needs attention'],
        ['restarter_exhausted', 'Controller needs attention'],
        ['health_recovered', 'Controller health recovered'],
    ])('%s says “%s”', async (alertType, title) => {
        const t = await homeWithOptedInOwner()

        expect(await report(t, { alertType })).toBe(200)
        await pass(t, 1)

        expect(sent.map((push) => push.title)).toEqual([title])
    })

    test('is refused when it is not exactly an alert type', async () => {
        const t = await homeWithOptedInOwner()
        for (const body of [
            {},
            null,
            { alertType: 'constructor' },
            { alertType: 'health_critical', cpu: METRIC },
            { alertType: 'health_critical', name: HOME_NAME },
        ]) {
            expect(await report(t, body)).toBe(400)
        }
        await pass(t, 1)
        expect(sent).toEqual([])
    })

    test('needs a Controller session of a registered Controller', async () => {
        const t = await homeWithOptedInOwner()
        const body = JSON.stringify({ alertType: 'health_critical' })
        for (const caller of [t, as(t, OWNER)]) {
            const response = await caller.fetch('/controllers/health-alert', {
                method: 'POST',
                body,
            })
            expect(response.status).toBe(401)
        }
        expect(await report(t, JSON.parse(body), OTHER_HOME)).toBe(404)
        await pass(t, 1)
        expect(sent).toEqual([])
    })

    test('is rate-limited for each Controller on its own', async () => {
        const t = await homeWithOptedInOwner()
        await addHome(t, OTHER_HOME)
        for (let count = 0; count < HEALTH_ALERT_LIMIT.capacity; count += 1) {
            expect(await report(t)).toBe(200)
        }

        expect(await report(t)).toBe(429)
        expect(await report(t, undefined, OTHER_HOME)).toBe(200)
        vi.advanceTimersByTime(HEALTH_ALERT_LIMIT.period)
        expect(await report(t)).toBe(200)
        await t.finishInProgressScheduledFunctions()
    })

    test('is not sent to a phone that opted out before it left', async () => {
        const t = await homeWithOptedInOwner()
        expect(await report(t)).toBe(200)
        await as(t, OWNER).mutation(api.healthPush.unregister, {
            controllerId: HOME,
            accessClientId: phoneOf(OWNER),
        })
        await pass(t, 1)
        expect(sent).toEqual([])
    })
})

describe('Sending through Expo', () => {
    test.each([
        'offline' as const,
        429,
        503,
    ])('tries again after %s and sends once', async (failure) => {
        const t = await homeWithOptedInOwner()
        failures = [failure]
        expect(await report(t)).toBe(200)
        await pass(t, 1)
        expect(sent).toEqual([])

        await pass(t, MINUTE)
        expect(sent).toHaveLength(1)
    })

    test('gives up after a few tries, and at once on a request Expo refuses', async () => {
        const t = await homeWithOptedInOwner()
        failures = Array(20).fill('offline')
        expect(await report(t)).toBe(200)
        for (let count = 0; count < 8; count += 1) await pass(t, 15 * MINUTE)
        expect(payloads).toHaveLength(4)

        failures = [400]
        expect(await report(t)).toBe(200)
        for (let count = 0; count < 3; count += 1) await pass(t, 15 * MINUTE)
        expect(payloads).toHaveLength(5)
        expect(sent).toEqual([])
    })

    test('forgets a phone Expo can’t reach, from the ticket or the receipt', async () => {
        const t = await homeWithOptedInOwner()
        await publish(t, SECOND_OWNER)
        await optIn(t, SECOND_OWNER)
        await publish(t, 'user_third')
        await optIn(t, 'user_third')
        const unreachable = {
            status: 'error',
            details: { error: 'DeviceNotRegistered' },
        }
        answerPush = (push) =>
            push.to === tokenOf(OWNER)
                ? unreachable
                : { status: 'ok', id: `ticket-${push.to}` }
        receipts = {
            [`ticket-${tokenOf(SECOND_OWNER)}`]: unreachable,
            [`ticket-${tokenOf('user_third')}`]: {
                status: 'error',
                details: { error: 'MessageRateExceeded' },
            },
        }

        expect(await report(t)).toBe(200)
        await pass(t, 1)
        expect(await optedIn(t)).toEqual([SECOND_OWNER, 'user_third'].sort())

        await pass(t, 15 * MINUTE)
        expect(receiptsAsked.flat()).toHaveLength(2)
        expect(await optedIn(t)).toEqual(['user_third'])
    })

    test('keeps a phone that got a new token before the receipt came', async () => {
        const t = await homeWithOptedInOwner()
        receipts = {
            [`ticket-${tokenOf(OWNER)}`]: {
                status: 'error',
                details: { error: 'DeviceNotRegistered' },
            },
        }
        expect(await report(t)).toBe(200)
        await pass(t, 1)
        await optIn(t, OWNER, { expoPushToken: 'ExponentPushToken[renewed]' })
        await pass(t, 15 * MINUTE)

        expect(receiptsAsked).toHaveLength(1)
        expect(await optedIn(t)).toEqual([OWNER])
    })

    test('uses the Expo access token when one is set', async () => {
        const t = await homeWithOptedInOwner()
        vi.stubEnv('EXPO_ACCESS_TOKEN', 'expo-access')
        expect(await report(t)).toBe(200)
        await pass(t, 1)

        expect(vi.mocked(fetch).mock.calls[0]?.[1]?.headers).toMatchObject({
            Authorization: 'Bearer expo-access',
        })
    })
})

describe('A Plan or a Trial', () => {
    async function alerted(t: TestConvex) {
        sent = []
        expect(await report(t)).toBe(200)
        await pass(t, 1)
        return sent.map((push) => push.to)
    }

    test.each([
        'supporter',
        'whale',
    ] as const)('of an Owner on %s alerts every opted-in Owner', async (plan) => {
        const t = await homeWithOptedInOwner({ trial: false })
        await publish(t, SECOND_OWNER)
        await optIn(t, SECOND_OWNER)
        await setPlan(t, OWNER, plan)

        expect((await alerted(t)).sort()).toEqual([
            tokenOf(OWNER),
            tokenOf(SECOND_OWNER),
        ])
    })

    test('is needed, and a Member’s Plan does not count', async () => {
        const t = await homeWithOptedInOwner({ trial: false })
        await publish(t, MEMBER, { role: 'member' })
        await setPlan(t, MEMBER, 'whale')

        expect(await alerted(t)).toEqual([])
    })

    test('covers only as many Homes as the Plan allows', async () => {
        vi.stubEnv('PLANS_ENFORCE_HOMES', 'true')
        const t = await homeWithOptedInOwner({ trial: false })
        vi.advanceTimersByTime(MINUTE)
        await addHome(t, OTHER_HOME, { trial: false })
        await publish(t, OWNER, { controllerId: OTHER_HOME })
        await optIn(t, OWNER, { controllerId: OTHER_HOME })
        await setPlan(t, OWNER, 'supporter')

        expect(await report(t, undefined, OTHER_HOME)).toBe(200)
        await pass(t, 1)
        expect(sent).toEqual([])
        expect(await alerted(t)).toEqual([tokenOf(OWNER)])
    })

    test('stops alerts when the Trial ends', async () => {
        const t = await homeWithOptedInOwner()
        expect(await alerted(t)).toEqual([tokenOf(OWNER)])
        vi.advanceTimersByTime(30 * DAY)
        expect(await alerted(t)).toEqual([])
    })

    test('brings alerts back to the same phones without asking again', async () => {
        const t = await homeWithOptedInOwner({ trial: false })
        await setPlan(t, OWNER, 'supporter')
        expect(await alerted(t)).toEqual([tokenOf(OWNER)])

        await setPlan(t, OWNER, 'community')
        expect(await alerted(t)).toEqual([])
        expect(await optedIn(t)).toEqual([OWNER])

        await setPlan(t, OWNER, 'supporter')
        expect(await alerted(t)).toEqual([tokenOf(OWNER)])
    })

    test('is not needed to opt in or out', async () => {
        const t = await homeWithOptedInOwner({ trial: false })
        expect(await optedIn(t)).toEqual([OWNER])
        await as(t, OWNER).mutation(api.healthPush.unregister, {
            controllerId: HOME,
            accessClientId: phoneOf(OWNER),
        })
        expect(await optedIn(t)).toEqual([])
    })
})

describe('Losing the right to health alerts', () => {
    test.each([
        ['the Access Client is revoked', { accessClientIds: [] }],
        ['the Owner is demoted', { role: 'member' }],
        ['the Membership ends', { state: 'ended', accessClientIds: [] }],
    ] as const)('when %s, its token is removed', async (_, change) => {
        const t = await homeWithOptedInOwner()
        await publish(t, SECOND_OWNER)
        await optIn(t, SECOND_OWNER)

        await publish(t, OWNER, {
            sequence: 2,
            ...change,
        } as Partial<MembershipProjection>)

        expect(await optedIn(t)).toEqual([SECOND_OWNER])
        expect(await report(t)).toBe(200)
        await pass(t, 1)
        expect(sent.map((push) => push.to)).toEqual([tokenOf(SECOND_OWNER)])
    })

    test('a republished Owner keeps theirs', async () => {
        const t = await homeWithOptedInOwner()
        await publish(t, OWNER, { sequence: 2 })
        expect(await optedIn(t)).toEqual([OWNER])
    })

    test('an Owner not yet published after a restore is skipped, then alerted again', async () => {
        const t = await homeWithOptedInOwner()
        const alertType = 'health_critical'
        await publish(t, SECOND_OWNER, { identityEpoch: 2 })
        expect(await report(t, { alertType }, HOME, 2)).toBe(200)
        await pass(t, 1)
        expect(sent).toEqual([])

        await publish(t, OWNER, { identityEpoch: 2 })
        expect(await report(t, { alertType }, HOME, 2)).toBe(200)
        await pass(t, 1)
        expect(sent.map((push) => push.to)).toEqual([tokenOf(OWNER)])
    })

    test('deregistering the Home removes its tokens and no others', async () => {
        const t = await homeWithOptedInOwner()
        await addHome(t, OTHER_HOME)
        await publish(t, OWNER, { controllerId: OTHER_HOME })
        await optIn(t, OWNER, { controllerId: OTHER_HOME })

        await asController(t).fetch('/controllers/deregister', {
            method: 'POST',
        })

        expect((await rows(t)).map((row) => row.controllerId)).toEqual([
            OTHER_HOME,
        ])
    })
})

describe('Privacy', () => {
    test('no Home name, Device name or metric value reaches a push row, a scheduled send or Expo', async () => {
        const t = await homeWithOptedInOwner()
        expect(await report(t, { alertType: 'health_critical' })).toBe(200)
        expect(
            await report(t, {
                alertType: 'health_critical',
                home: HOME_NAME,
                device: DEVICE_NAME,
                disk: METRIC,
            })
        ).toBe(400)
        await pass(t, 1)
        await pass(t, 15 * MINUTE)

        const scheduled = await t.run((ctx) =>
            ctx.db.system.query('_scheduled_functions').collect()
        )
        expect(scheduled.length).toBeGreaterThan(0)
        const exposed = JSON.stringify([await rows(t), scheduled, payloads])
        for (const secret of [HOME_NAME, DEVICE_NAME, METRIC]) {
            expect(exposed.includes(secret), secret).toBe(false)
        }

        const [row] = await rows(t)
        expect(sent).toEqual([
            {
                to: tokenOf(OWNER),
                title: 'Controller needs attention',
                body: 'Open the System page in Nemu to see what’s wrong.',
                sound: 'default',
                priority: 'high',
                channelId: 'controller-health',
                data: { registrationId: row?._id },
            },
        ])
        for (const id of [HOME, OWNER, phoneOf(OWNER)]) {
            expect(JSON.stringify(sent[0]?.data).includes(id), id).toBe(false)
        }
    })
})
