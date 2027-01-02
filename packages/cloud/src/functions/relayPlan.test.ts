import rateLimiter from '@convex-dev/rate-limiter/test'
import {
    b64urlDecode,
    b64urlEncode,
    deriveControllerId,
    ed25519PublicKey,
    ed25519Signer,
    signControllerRegistration,
    signControllerSession,
    signInvitationProjection,
    signMembershipProjection,
} from '@nemu/protocol/relay-crypto'
import { convexTest } from 'convex-test'
import { exportPKCS8, generateKeyPair } from 'jose'
import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
    vi,
} from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { errorCode } from '../lib/errors'
import type { Plan } from '../lib/plans'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const secret = new Uint8Array(32).fill(7)
const publicKey = ed25519PublicKey(secret)
const signer = ed25519Signer(secret)
const HOME = deriveControllerId(publicKey)
const OWNER = 'user_owner'
const MEMBER = 'user_member'
const PHONE = 'owner-phone'
const MEMBER_PHONE = 'member-phone'
const PUBLIC_IP = '203.0.113.7'
const DAY = 24 * 60 * 60 * 1000

let jwtPrivateKey: string

beforeAll(async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true })
    jwtPrivateKey = await exportPKCS8(privateKey)
})

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'))
    vi.stubEnv('CONTROLLER_JWT_PRIVATE_KEY', jwtPrivateKey)
    vi.stubEnv('CONVEX_SITE_URL', 'https://nemu-test.convex.site')
    vi.stubEnv('PLANS_ENFORCE_RELAY', 'true')
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

const as = (t: TestConvex, subject: string, email?: string) =>
    t.withIdentity({ subject, issuer: 'https://clerk.nemu.test', email })

const controller = (t: TestConvex) =>
    t.withIdentity({ subject: HOME, issuer: CONTROLLER_JWT_ISSUER })

async function post(
    caller: TestConvex | ReturnType<typeof controller>,
    path: string,
    body: unknown = {},
    headers: Record<string, string> = {}
) {
    const response = await caller.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
}

async function challenge(t: TestConvex) {
    const { body } = await post(t, '/controllers/challenge', {
        controllerId: HOME,
    })
    const nonce = b64urlDecode(body.nonce)
    if (!nonce) throw new Error('no nonce')
    return { text: body.nonce as string, nonce }
}

async function register(t: TestConvex, name = 'Lake House') {
    const { text, nonce } = await challenge(t)
    return await post(t, '/controllers/register', {
        controllerId: HOME,
        publicKey: btoa(String.fromCharCode(...publicKey)),
        name,
        nonce: text,
        signature: b64urlEncode(
            await signControllerRegistration(signer, {
                controllerId: HOME,
                publicKey,
                name,
                nonce,
            })
        ),
    })
}

async function publishMembership(
    t: TestConvex,
    accountId: string,
    role: 'owner' | 'member',
    accessClientId: string
) {
    const signed = await signMembershipProjection(
        {
            controllerId: HOME,
            identityEpoch: 1,
            membershipId: `membership-${accountId}`,
            accountId,
            state: 'active',
            role,
            sequence: 1,
            accessClientIds: [accessClientId],
        },
        signer
    )
    return await post(controller(t), '/membership/publish', { signed })
}

async function claimedHome() {
    const t = setup()
    await register(t)
    await publishMembership(t, OWNER, 'owner', PHONE)
    await publishMembership(t, MEMBER, 'member', MEMBER_PHONE)
    return t
}

async function setPlan(t: TestConvex, accountId: string, plan: Plan) {
    await t.mutation(internal.clerk.setAccountPlan, {
        accountId,
        plan,
        eventAt: Date.now(),
    })
}

async function startTrial(t: TestConvex) {
    const startedAt = Date.now()
    await t.run(async (ctx) => {
        await ctx.db.insert('trials', {
            controllerId: HOME,
            startedAt,
            endsAt: startedAt + 30 * DAY,
        })
    })
}

function request(requestId: string, accessClientId = PHONE) {
    return {
        header: {
            controllerId: HOME,
            identityEpoch: 1,
            accessClientId,
            requestId,
            counter: 1,
            expiresAt: Date.now() + 20_000,
        },
        enc: 'enc',
        ciphertext: 'request',
        signature: 'signature',
    }
}

const reply = (requestId: string, counter?: number) => ({
    header: {
        controllerId: HOME,
        identityEpoch: 1,
        accessClientId: PHONE,
        requestId,
        ...(counter === undefined ? {} : { counter }),
    },
    ciphertext: 'reply',
    signature: 'signature',
})

async function send(
    t: TestConvex,
    requestId = 'req',
    accountId = OWNER,
    accessClientId = PHONE
) {
    try {
        await as(t, accountId).mutation(api.relay.send, {
            sealed: request(requestId, accessClientId),
        })
        return 'sent'
    } catch (error) {
        const code = errorCode(error)
        if (code === null) throw error
        return code
    }
}

const mailbox = (t: TestConvex) =>
    t.run(async (ctx) =>
        (await ctx.db.query('relayMessages').collect()).map(
            ({ kind, requestId }) => `${kind} ${requestId}`
        )
    )

const replies = (t: TestConvex, requestIds: string[]) =>
    as(t, OWNER).query(api.relay.responses, {
        controllerId: HOME,
        accessClientId: PHONE,
        requestIds,
    })

describe('A Relay request', () => {
    test('from an uncovered Home is refused and stored nowhere', async () => {
        const t = await claimedHome()

        expect(await send(t)).toBe('relay_plan_required')
        expect(await mailbox(t)).toEqual([])
    })

    test('goes through while the Relay rule is off', async () => {
        vi.stubEnv('PLANS_ENFORCE_RELAY', 'false')
        const t = await claimedHome()

        expect(await send(t)).toBe('sent')
    })

    test('goes through on every paid Plan, for an Owner and a Member', async () => {
        for (const plan of ['supporter', 'whale'] as const) {
            const t = await claimedHome()
            await setPlan(t, OWNER, plan)

            expect(await send(t), plan).toBe('sent')
            expect(await send(t, 'theirs', MEMBER, MEMBER_PHONE), plan).toBe(
                'sent'
            )
        }
    })

    test('goes through during a Trial and is refused the moment it ends', async () => {
        const t = await claimedHome()
        await startTrial(t)

        vi.advanceTimersByTime(30 * DAY - 1)
        expect(await send(t, 'last')).toBe('sent')
        vi.advanceTimersByTime(1)
        expect(await send(t, 'late')).toBe('relay_plan_required')
    })

    test('is refused when only a Member has a Plan', async () => {
        const t = await claimedHome()
        await setPlan(t, MEMBER, 'whale')

        expect(await send(t, 'req', MEMBER, MEMBER_PHONE)).toBe(
            'relay_plan_required'
        )
    })

    test('is refused for a Home the Plan has no slot for', async () => {
        vi.stubEnv('PLANS_ENFORCE_HOMES', 'true')
        const t = await claimedHome()
        await setPlan(t, OWNER, 'supporter')
        expect(await send(t, 'only-home')).toBe('sent')

        await t.run(async (ctx) => {
            await ctx.db.insert('controllers', {
                controllerId: 'nemu_older',
                publicKey: 'older',
                name: 'Older',
                registeredAt: Date.now() - DAY,
            })
            await ctx.db.insert('membershipRoutes', {
                controllerId: 'nemu_older',
                identityEpoch: 1,
                membershipId: 'older',
                accountId: OWNER,
                state: 'active',
                role: 'owner',
                sequence: 1,
                accessClientIds: [],
                signature: 'signature',
            })
        })

        expect(await send(t, 'second-home')).toBe('relay_plan_required')
    })

    test('from someone outside the Home says nothing about its Plan', async () => {
        const t = await claimedHome()

        expect(await send(t, 'req', 'user_stranger', 'stranger')).toBe(
            'no_membership'
        )
    })

    test('works again as soon as the Home is covered', async () => {
        const t = await claimedHome()
        expect(await send(t)).toBe('relay_plan_required')
        await setPlan(t, OWNER, 'supporter')
        expect(await send(t)).toBe('sent')
    })
})

describe('When a Home loses coverage', () => {
    async function lapsedHome() {
        const t = await claimedHome()
        await setPlan(t, OWNER, 'supporter')
        await send(t, 'accepted')
        await send(t, 'watch')
        vi.advanceTimersByTime(1000)
        await setPlan(t, OWNER, 'community')
        return t
    }

    test('a request it already accepted is delivered, answered, read and acknowledged', async () => {
        const t = await lapsedHome()

        const pending = await controller(t).query(api.relay.pendingForMe, {})
        expect(pending.map(({ header }) => header.requestId)).toEqual([
            'accepted',
            'watch',
        ])
        await controller(t).mutation(api.relay.respondAsController, {
            sealed: reply('accepted'),
        })
        expect(
            (
                await post(controller(t), '/relay/respond', {
                    sealed: reply('watch'),
                })
            ).status
        ).toBe(200)

        const answers = await replies(t, ['accepted', 'watch'])
        expect(answers.map(({ kind }) => kind)).toEqual([
            'response',
            'response',
        ])
        await as(t, OWNER).mutation(api.relay.acknowledge, {
            messageIds: answers.map(({ _id }) => _id),
        })
        expect(await mailbox(t)).toEqual([])
    })

    test('a push is dropped without an error, on both of the Controller’s paths', async () => {
        const t = await lapsedHome()

        expect(
            await controller(t).mutation(api.relay.respondAsController, {
                sealed: reply('watch', 1),
            })
        ).toBeNull()
        expect(
            await post(controller(t), '/relay/respond', {
                sealed: reply('watch', 2),
            })
        ).toEqual({ status: 200, body: { ok: true, id: null } })

        expect(await replies(t, ['watch'])).toEqual([])
        expect(await mailbox(t)).toEqual(['request accepted', 'request watch'])
    })

    test('a push waiting to be read can still be read and acknowledged', async () => {
        const t = await claimedHome()
        await setPlan(t, OWNER, 'supporter')
        await controller(t).mutation(api.relay.respondAsController, {
            sealed: reply('watch', 1),
        })
        vi.advanceTimersByTime(1000)
        await setPlan(t, OWNER, 'community')

        const [push] = await replies(t, ['watch'])
        if (!push) throw new Error('the push is gone')
        await as(t, OWNER).mutation(api.relay.acknowledge, {
            messageIds: [push._id],
        })
        expect(await mailbox(t)).toEqual([])
    })
})

describe('Without a Plan, and with the Relay rule on, a Home can still', () => {
    test('register, rename itself and get a Controller session', async () => {
        const t = setup()
        expect((await register(t)).status).toBe(200)
        expect((await register(t, 'Cabin')).status).toBe(200)

        const { text, nonce } = await challenge(t)
        const session = await post(t, '/controllers/session', {
            controllerId: HOME,
            nonce: text,
            signature: b64urlEncode(
                await signControllerSession(signer, {
                    controllerId: HOME,
                    nonce,
                })
            ),
        })
        expect(session).toMatchObject({
            status: 200,
            body: { token: expect.any(String) },
        })
    })

    test('be found on the home network and claimed', async () => {
        const t = setup()
        await register(t)
        const address = { 'X-Forwarded-For': PUBLIC_IP }
        await post(
            controller(t),
            '/controllers/claim-window',
            { open: true, closesAt: Date.now() + 5 * 60_000 },
            address
        )
        const listed = await as(t, OWNER).fetch(
            '/controllers/on-your-network',
            {
                headers: address,
            }
        )
        expect(await listed.json()).toMatchObject({
            controllers: [{ controllerId: HOME }],
        })

        expect(await publishMembership(t, OWNER, 'owner', PHONE)).toEqual({
            status: 200,
            body: { outcome: 'stored' },
        })
        expect(
            (await as(t, OWNER).query(api.controllers.listMine, {})).map(
                (home) => home.controllerId
            )
        ).toEqual([HOME])
    })

    test('invite a Member and publish their Membership', async () => {
        const t = await claimedHome()
        const signed = await signInvitationProjection(
            {
                controllerId: HOME,
                identityEpoch: 1,
                invitationId: 'invitation-1',
                email: 'guest@example.com',
                state: 'pending',
                sequence: 1,
            },
            signer
        )
        expect(
            await post(controller(t), '/invitations/publish', { signed })
        ).toEqual({ status: 200, body: { outcome: 'stored' } })
        expect(
            await as(t, 'user_guest', 'guest@example.com').query(
                api.invitations.listMine,
                {}
            )
        ).toHaveLength(1)

        await publishMembership(t, 'user_guest', 'member', 'guest-phone')
        expect(
            await as(t, 'user_guest').query(api.relay.membership, {
                controllerId: HOME,
                membershipId: 'membership-user_guest',
            })
        ).toMatchObject({ projection: { state: 'active', role: 'member' } })
    })

    test('open a Local link from a browser', async () => {
        const t = await claimedHome()
        const setupId = await as(t, OWNER).mutation(api.setup.postOffer, {
            controllerId: HOME,
            offer: 'offer',
        })
        expect(
            await controller(t).query(api.setup.offersForMe, {})
        ).toMatchObject([{ setupId, offer: 'offer' }])
        await controller(t).mutation(api.setup.answerAsController, {
            setupId,
            answer: 'answer',
        })
        expect(await as(t, OWNER).query(api.setup.answer, { setupId })).toBe(
            'answer'
        )
    })

    test('list, download and restore its Cloud backups until the 30 days are over', async () => {
        const t = await claimedHome()
        await setPlan(t, OWNER, 'supporter')
        await post(controller(t), '/backups/opt-in', { on: true })
        const archive = new Blob(['sealed archive'])
        const digest = await crypto.subtle.digest(
            'SHA-256',
            await archive.arrayBuffer()
        )
        const storageId = await t.run((ctx) => ctx.storage.store(archive))
        expect(
            (
                await post(controller(t), '/backups/record', {
                    storageId,
                    sha256: btoa(
                        String.fromCharCode(...new Uint8Array(digest))
                    ),
                    createdAt: Date.now(),
                    bytes: archive.size,
                    platformVersion: '2027.1.0',
                    keyGeneration: 1,
                })
            ).status
        ).toBe(200)
        vi.advanceTimersByTime(1000)
        await setPlan(t, OWNER, 'community')
        vi.advanceTimersByTime(30 * DAY - 1000)
        await t.mutation(internal.cloudBackups.sweep, {})

        expect(await send(t)).toBe('relay_plan_required')
        const { backups } = await as(t, OWNER).query(
            api.cloudBackups.listForHome,
            { controllerId: HOME }
        )
        expect(backups).toHaveLength(1)
        expect(await as(t, OWNER).query(api.cloudBackups.listMine, {})).toEqual(
            [expect.objectContaining({ controllerId: HOME })]
        )
        const [backup] = backups
        if (!backup) throw new Error('no backup')
        for (const forControllerId of [undefined, HOME]) {
            const { url } = await as(t, OWNER).mutation(
                api.cloudBackups.downloadGrant,
                {
                    backupId: backup.backupId,
                    ...(forControllerId ? { forControllerId } : {}),
                }
            )
            const caller = forControllerId ? controller(t) : t
            const { pathname, search } = new URL(url)
            expect(
                (await caller.fetch(pathname + search, { method: 'GET' }))
                    .status
            ).toBe(302)
        }
        expect(
            await post(controller(t), '/backups/identity-epoch', {
                controllerId: HOME,
            })
        ).toEqual({ status: 200, body: { identityEpoch: 1 } })
    })
})
