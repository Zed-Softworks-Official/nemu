import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import {
    CLAIM_WINDOW_MS,
    MAX_SETUP_CHARS,
    SETUP_ACCOUNT_LIMIT,
    SETUP_CONTROLLER_LIMIT,
    SETUP_TTL_MS,
} from '../lib/setup'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const CONTROLLER_ID = 'controller-1'
const USER_ID = 'user-1'
const OFFER = 'v=0 offer-sdp'
const ANSWER = 'signed-answer'

function newConvex() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof newConvex>

function setup() {
    const t = newConvex()
    return { t, client: account(t, USER_ID), controller: asController(t) }
}

function account(t: TestConvex, subject: string) {
    return t.withIdentity({ subject, issuer: 'https://clerk.nemu.test' })
}

function asController(t: TestConvex, controllerId = CONTROLLER_ID) {
    return t.withIdentity({
        subject: controllerId,
        issuer: CONTROLLER_JWT_ISSUER,
    })
}

async function seedController(t: TestConvex, controllerId = CONTROLLER_ID) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: 'public-key',
            name: `Home ${controllerId}`,
            registeredAt: Date.now(),
        })
    })
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
})

afterEach(() => {
    vi.useRealTimers()
})

describe('Connection-setup mailbox', () => {
    test('the Controller reads an offer for it and the poster reads its answer', async () => {
        const { t, client, controller } = setup()
        await seedController(t)

        const setupId = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })
        expect(await client.query(api.setup.answer, { setupId })).toBeNull()

        const offers = await controller.query(api.setup.offersForMe, {})
        expect(offers).toEqual([{ setupId, offer: OFFER, accountId: USER_ID }])

        await controller.mutation(api.setup.answerAsController, {
            setupId,
            answer: ANSWER,
        })
        expect(await client.query(api.setup.answer, { setupId })).toBe(ANSWER)
        expect(await controller.query(api.setup.offersForMe, {})).toEqual([])
    })

    test("the Controller reads the poster's verified email, so Core can tell an invitee", async () => {
        const { t, controller } = setup()
        await seedController(t)
        const invitee = t.withIdentity({
            subject: 'invitee-1',
            issuer: 'https://clerk.nemu.test',
            email: ' Invitee@Example.com ',
        })

        const setupId = await invitee.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })

        expect(await controller.query(api.setup.offersForMe, {})).toEqual([
            {
                setupId,
                offer: OFFER,
                accountId: 'invitee-1',
                accountEmail: 'invitee@example.com',
            },
        ])
    })

    test('only the Controller it names reads an offer or answers it', async () => {
        const { t, client } = setup()
        await seedController(t)
        await seedController(t, 'controller-2')
        const other = asController(t, 'controller-2')
        const setupId = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })

        expect(await other.query(api.setup.offersForMe, {})).toEqual([])
        await expect(
            other.mutation(api.setup.answerAsController, {
                setupId,
                answer: ANSWER,
            })
        ).rejects.toThrow('not_found')
        expect(await client.query(api.setup.answer, { setupId })).toBeNull()
    })

    test('an Account cannot read the Controller side, nor another Account the answer', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        const setupId = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })
        await controller.mutation(api.setup.answerAsController, {
            setupId,
            answer: ANSWER,
        })

        const stranger = account(t, 'user-2')
        expect(await stranger.query(api.setup.answer, { setupId })).toBeNull()
        await expect(client.query(api.setup.offersForMe, {})).rejects.toThrow(
            'Controller authentication required'
        )
        await expect(
            client.mutation(api.setup.answerAsController, {
                setupId,
                answer: 'forged',
            })
        ).rejects.toThrow('Controller authentication required')
        await expect(t.query(api.setup.answer, { setupId })).rejects.toThrow(
            'Not authenticated'
        )
    })

    test('a Controller cannot post an offer, and nobody can post one signed out', async () => {
        const { t, controller } = setup()
        await seedController(t)
        const post = { controllerId: CONTROLLER_ID, offer: OFFER }

        await expect(
            controller.mutation(api.setup.postOffer, post)
        ).rejects.toThrow('Not authenticated')
        await expect(t.mutation(api.setup.postOffer, post)).rejects.toThrow(
            'Not authenticated'
        )
    })

    test('an offer for an unknown Controller, or an empty or oversized one, is refused', async () => {
        const { t, client } = setup()
        await seedController(t)

        await expect(
            client.mutation(api.setup.postOffer, {
                controllerId: 'controller-unknown',
                offer: OFFER,
            })
        ).rejects.toThrow('unknown_controller')
        for (const offer of ['', 'x'.repeat(MAX_SETUP_CHARS + 1)]) {
            await expect(
                client.mutation(api.setup.postOffer, {
                    controllerId: CONTROLLER_ID,
                    offer,
                })
            ).rejects.toThrow('malformed')
        }
    })

    test('an offer is answered once', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        const setupId = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })
        await controller.mutation(api.setup.answerAsController, {
            setupId,
            answer: ANSWER,
        })

        await expect(
            controller.mutation(api.setup.answerAsController, {
                setupId,
                answer: 'second',
            })
        ).rejects.toThrow('answered')
        expect(await client.query(api.setup.answer, { setupId })).toBe(ANSWER)
    })

    test('an offer and its answer expire within minutes and are deleted', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        const answered = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })
        await controller.mutation(api.setup.answerAsController, {
            setupId: answered,
            answer: ANSWER,
        })
        const waiting = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })

        vi.advanceTimersByTime(SETUP_TTL_MS - 1)
        expect(
            await client.query(api.setup.answer, { setupId: answered })
        ).toBe(ANSWER)
        expect(await controller.query(api.setup.offersForMe, {})).toHaveLength(
            1
        )

        vi.advanceTimersByTime(2)
        expect(
            await client.query(api.setup.answer, { setupId: answered })
        ).toBeNull()
        expect(await controller.query(api.setup.offersForMe, {})).toEqual([])
        await expect(
            controller.mutation(api.setup.answerAsController, {
                setupId: waiting,
                answer: ANSWER,
            })
        ).rejects.toThrow('not_found')

        expect(await t.mutation(internal.setup.cleanup, {})).toBe(2)
        expect(
            await t.run(async (ctx) => ctx.db.query('setupOffers').collect())
        ).toEqual([])
    })

    test('one Account may post only so many offers at once', async () => {
        const { t, client } = setup()
        await seedController(t)
        await seedController(t, 'controller-2')

        for (let i = 0; i < SETUP_ACCOUNT_LIMIT.capacity; i++) {
            await client.mutation(api.setup.postOffer, {
                controllerId: i % 2 ? CONTROLLER_ID : 'controller-2',
                offer: OFFER,
            })
        }
        await expect(
            client.mutation(api.setup.postOffer, {
                controllerId: 'controller-2',
                offer: OFFER,
            })
        ).rejects.toThrow('RateLimited')

        await account(t, 'user-2').mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })
        vi.advanceTimersByTime(SETUP_ACCOUNT_LIMIT.period)
        await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer: OFFER,
        })
    })

    test('one Controller receives only so many offers at once', async () => {
        const { t } = setup()
        await seedController(t)
        await seedController(t, 'controller-2')

        for (let i = 0; i < SETUP_CONTROLLER_LIMIT.capacity; i++) {
            await account(t, `user-${i}`).mutation(api.setup.postOffer, {
                controllerId: CONTROLLER_ID,
                offer: OFFER,
            })
        }
        await expect(
            account(t, 'user-last').mutation(api.setup.postOffer, {
                controllerId: CONTROLLER_ID,
                offer: OFFER,
            })
        ).rejects.toThrow('RateLimited')

        await account(t, 'user-last').mutation(api.setup.postOffer, {
            controllerId: 'controller-2',
            offer: OFFER,
        })
    })
})

describe('Claim window and "on your network"', () => {
    const HOME_IP = '203.0.113.7'

    async function reportWindow(
        caller: TestConvex | ReturnType<TestConvex['withIdentity']>,
        body: unknown,
        forwardedFor = HOME_IP
    ) {
        return await caller.fetch('/controllers/claim-window', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Forwarded-For': forwardedFor,
            },
            body: JSON.stringify(body),
        })
    }

    async function onNetwork(
        caller: TestConvex | ReturnType<TestConvex['withIdentity']>,
        forwardedFor = HOME_IP
    ) {
        return await caller.fetch('/controllers/on-your-network', {
            method: 'GET',
            headers: { 'X-Forwarded-For': forwardedFor },
        })
    }

    async function listed(
        caller: ReturnType<TestConvex['withIdentity']>,
        forwardedFor = HOME_IP
    ) {
        const response = await onNetwork(caller, forwardedFor)
        expect(response.status).toBe(200)
        return ((await response.json()) as { controllers: unknown[] })
            .controllers
    }

    function closesIn(ms: number) {
        return { open: true, closesAt: Date.now() + ms }
    }

    async function storedWindows(t: TestConvex) {
        return await t.run(async (ctx) =>
            ctx.db.query('openClaimWindows').collect()
        )
    }

    test("a browser on the Controller's public network lists it while its Claim window is open", async () => {
        const { t, client, controller } = setup()
        await seedController(t)

        expect(await listed(client)).toEqual([])
        const response = await reportWindow(controller, closesIn(10 * 60_000))
        expect(response.status).toBe(200)

        expect(await listed(client)).toEqual([
            { controllerId: CONTROLLER_ID, name: `Home ${CONTROLLER_ID}` },
        ])
        expect(await listed(client, '198.51.100.20')).toEqual([])
    })

    test('closing the Claim window clears the public IP', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        await reportWindow(controller, closesIn(10 * 60_000))

        const response = await reportWindow(controller, { open: false })
        expect(response.status).toBe(200)

        expect(await listed(client)).toEqual([])
        expect(await storedWindows(t)).toEqual([])
    })

    test('an expired Claim window is not listed and its public IP is deleted', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        await reportWindow(controller, closesIn(10 * 60_000))

        vi.advanceTimersByTime(10 * 60_000 + 1)
        expect(await listed(client)).toEqual([])
        await t.mutation(internal.setup.cleanup, {})
        expect(await storedWindows(t)).toEqual([])
    })

    test('a reported window never outlasts the Claim window length', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        await reportWindow(controller, closesIn(2 * CLAIM_WINDOW_MS))

        vi.advanceTimersByTime(CLAIM_WINDOW_MS + 1)
        expect(await listed(client)).toEqual([])
    })

    test('an IPv6 network matches on its /64 prefix', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        await reportWindow(controller, closesIn(60_000), '2001:db8:1:2::10')

        expect(await listed(client, '2001:DB8:1:2:abcd::1')).toHaveLength(1)
        expect(await listed(client, '2001:db8:1:3::10')).toEqual([])
    })

    test('the address Convex appends to X-Forwarded-For counts, not one a caller sent', async () => {
        const { t, client, controller } = setup()
        await seedController(t)
        await reportWindow(
            controller,
            closesIn(60_000),
            `198.51.100.9, ${HOME_IP}`
        )

        expect(await listed(client)).toHaveLength(1)
        expect(await listed(client, `${HOME_IP}, 198.51.100.20`)).toEqual([])
    })

    test('only an Account lists, and only a known Controller reports its window', async () => {
        const { t, client, controller } = setup()
        await seedController(t)

        expect((await onNetwork(t)).status).toBe(401)
        expect((await onNetwork(controller)).status).toBe(401)
        expect((await reportWindow(t, closesIn(60_000))).status).toBe(401)
        expect((await reportWindow(client, closesIn(60_000))).status).toBe(401)
        expect(
            (
                await reportWindow(
                    asController(t, 'controller-unknown'),
                    closesIn(60_000)
                )
            ).status
        ).toBe(404)
        expect((await reportWindow(controller, { open: 'yes' })).status).toBe(
            400
        )
        expect(
            (await reportWindow(controller, closesIn(60_000), '')).status
        ).toBe(400)
        expect(await storedWindows(t)).toEqual([])
    })

    test('the dashboard may call the listing from another origin', async () => {
        const { t } = setup()
        const response = await t.fetch('/controllers/on-your-network', {
            method: 'OPTIONS',
            headers: {
                Origin: 'https://app.nemu.sh',
                'Access-Control-Request-Method': 'GET',
                'Access-Control-Request-Headers': 'authorization',
            },
        })
        expect(response.status).toBe(204)
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
        expect(
            response.headers.get('Access-Control-Allow-Headers')?.toLowerCase()
        ).toContain('authorization')
    })
})
