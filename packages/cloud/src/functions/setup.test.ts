import rateLimiter from '@convex-dev/rate-limiter/test'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import {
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
    return { t, client: account(t, USER_ID), controller: controller(t) }
}

function account(t: TestConvex, subject: string) {
    return t.withIdentity({ subject, issuer: 'https://clerk.nemu.test' })
}

function controller(t: TestConvex, controllerId = CONTROLLER_ID) {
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
        expect(offers).toEqual([{ setupId, offer: OFFER }])

        await controller.mutation(api.setup.answerAsController, {
            setupId,
            answer: ANSWER,
        })
        expect(await client.query(api.setup.answer, { setupId })).toBe(ANSWER)
        expect(await controller.query(api.setup.offersForMe, {})).toEqual([])
    })

    test('only the Controller it names reads an offer or answers it', async () => {
        const { t, client } = setup()
        await seedController(t)
        await seedController(t, 'controller-2')
        const other = controller(t, 'controller-2')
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
