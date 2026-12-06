// NEM-134: Controllers authenticate to Convex with a signed challenge
// (ADR-0009). Registration binds a Controller ID to the first key that
// registers it, a Controller session needs a signature over a fresh,
// single-use Convex nonce, and every other Controller endpoint accepts only
// that session.

import rateLimiter from '@convex-dev/rate-limiter/test'
import {
    b64urlDecode,
    b64urlEncode,
    deriveControllerId,
    ed25519PublicKey,
    ed25519Signer,
    lvCat,
    signControllerRegistration,
    signControllerSession,
    utf8Encode,
} from '@nemu/protocol/relay-crypto'
import { convexTest } from 'convex-test'
import { decodeJwt, exportPKCS8, generateKeyPair } from 'jose'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const controllerSecret = new Uint8Array(32).fill(7)
const impostorSecret = new Uint8Array(32).fill(9)
const CONTROLLER_ID = deriveControllerId(ed25519PublicKey(controllerSecret))
const OTHER_CONTROLLER_ID = deriveControllerId(
    ed25519PublicKey(new Uint8Array(32).fill(11))
)
const OLD_FORMAT_CONTROLLER_ID = 'nemu_0123456789abcdef'

let jwtPrivateKey: string

beforeAll(async () => {
    const { privateKey } = await generateKeyPair('ES256', {
        extractable: true,
    })
    jwtPrivateKey = await exportPKCS8(privateKey)
})

function setup() {
    vi.stubEnv('CONTROLLER_JWT_PRIVATE_KEY', jwtPrivateKey)
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
})

function nonceBytes(nonce: string): Uint8Array {
    const bytes = b64urlDecode(nonce)
    if (bytes === null) throw new Error('nonce is not base64url')
    return bytes
}

function base64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes))
}

async function post(
    t: TestConvex | ReturnType<TestConvex['withIdentity']>,
    path: string,
    body: unknown
) {
    const response = await t.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
}

async function challenge(t: TestConvex, controllerId = CONTROLLER_ID) {
    const { status, body } = await post(t, '/controllers/challenge', {
        controllerId,
    })
    expect(status).toBe(200)
    return body.nonce as string
}

async function registrationBody(
    t: TestConvex,
    {
        secret = controllerSecret,
        signWith = secret,
        controllerId = CONTROLLER_ID,
        name = 'Home',
        nonce,
    }: {
        secret?: Uint8Array
        signWith?: Uint8Array
        controllerId?: string
        name?: string
        nonce?: string
    } = {}
) {
    const challengeNonce = nonce ?? (await challenge(t, controllerId))
    const publicKey = ed25519PublicKey(secret)
    const signature = await signControllerRegistration(
        ed25519Signer(signWith),
        {
            controllerId,
            publicKey,
            name,
            nonce: nonceBytes(challengeNonce),
        }
    )
    return {
        controllerId,
        publicKey: base64(publicKey),
        name,
        nonce: challengeNonce,
        signature: b64urlEncode(signature),
    }
}

async function register(
    t: TestConvex,
    options: Parameters<typeof registrationBody>[1] = {}
) {
    return await post(
        t,
        '/controllers/register',
        await registrationBody(t, options)
    )
}

async function sessionBody(
    t: TestConvex,
    {
        secret = controllerSecret,
        controllerId = CONTROLLER_ID,
        nonce = '',
        identityEpoch,
    }: {
        secret?: Uint8Array
        controllerId?: string
        nonce?: string
        identityEpoch?: number
    } = {}
) {
    const challengeNonce = nonce || (await challenge(t, controllerId))
    const signature = await signControllerSession(ed25519Signer(secret), {
        controllerId,
        nonce: nonceBytes(challengeNonce),
    })
    return {
        controllerId,
        nonce: challengeNonce,
        signature: b64urlEncode(signature),
        ...(identityEpoch === undefined ? {} : { identityEpoch }),
    }
}

/**
 * The Controller has signed a Membership routing projection under
 * `identityEpoch`, as a restored Home does for every Membership.
 */
async function publishedUnderEpoch(t: TestConvex, identityEpoch: number) {
    await t.run(async (ctx) => {
        await ctx.db.insert('membershipRoutes', {
            controllerId: CONTROLLER_ID,
            identityEpoch,
            membershipId: `membership-${identityEpoch}`,
            accountId: 'user-1',
            state: 'active',
            sequence: 1,
            accessClientIds: ['access-client-1'],
            signature: 'signature',
        })
    })
}

async function storedController(t: TestConvex) {
    return await t.run((ctx) =>
        ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', CONTROLLER_ID)
            )
            .unique()
    )
}

describe('Registering a Controller', () => {
    test('a new Controller ID is bound to the key that signs its registration', async () => {
        const t = setup()

        const { status, body } = await register(t)

        expect(status).toBe(200)
        expect(decodeJwt(body.token).sub).toBe(CONTROLLER_ID)
        expect((await storedController(t))?.publicKey).toBe(
            base64(ed25519PublicKey(controllerSecret))
        )
    })

    test('a key that does not hash to the Controller ID cannot register it first', async () => {
        const t = setup()

        const attempt = await register(t, { secret: impostorSecret })

        expect(attempt).toEqual({
            status: 409,
            body: { error: 'controller_id_mismatch' },
        })
        expect(await storedController(t)).toBeNull()
        expect((await register(t)).status).toBe(200)
        expect((await storedController(t))?.publicKey).toBe(
            base64(ed25519PublicKey(controllerSecret))
        )
    })

    test('re-registering with the same key updates the name', async () => {
        const t = setup()
        await register(t)

        const again = await register(t, { name: 'Cabin' })

        expect(again.status).toBe(200)
        expect((await storedController(t))?.name).toBe('Cabin')
    })

    test('a registration signed by another key is refused, even with the right public key', async () => {
        const t = setup()

        const attempt = await register(t, { signWith: impostorSecret })

        expect(attempt).toEqual({
            status: 403,
            body: { error: 'bad_signature' },
        })
        expect(await storedController(t)).toBeNull()
    })

    test('a re-registration with a bad signature changes nothing', async () => {
        const t = setup()
        await register(t)
        const body = await registrationBody(t, { name: 'Evil' })

        const attempt = await post(t, '/controllers/register', {
            ...body,
            signature: b64urlEncode(new Uint8Array(64)),
        })

        expect(attempt.status).toBe(403)
        expect((await storedController(t))?.name).toBe('Home')
    })

    test('a registration in the old format, which signed a LAN address, is refused', async () => {
        const t = setup()
        const nonce = await challenge(t)
        const publicKey = ed25519PublicKey(controllerSecret)
        const v1 = lvCat(
            utf8Encode('nemu-controller-register-v1'),
            utf8Encode(CONTROLLER_ID),
            publicKey,
            utf8Encode('Home'),
            utf8Encode('192.168.1.20'),
            nonceBytes(nonce)
        )
        const signature = await ed25519Signer(controllerSecret).sign(v1)

        const attempt = await post(t, '/controllers/register', {
            controllerId: CONTROLLER_ID,
            publicKey: base64(publicKey),
            name: 'Home',
            lanIp: '192.168.1.20',
            nonce,
            signature: b64urlEncode(signature),
        })

        expect(attempt).toEqual({
            status: 403,
            body: { error: 'bad_signature' },
        })
        expect(await storedController(t)).toBeNull()
    })

    test('registration keeps and answers no LAN address or hostname, whatever the body carries', async () => {
        const t = setup()
        const body = await registrationBody(t)

        const { status, body: answer } = await post(
            t,
            '/controllers/register',
            { ...body, lanIp: '192.168.1.20', lanHostname: 'evil.lan' }
        )

        expect(status).toBe(200)
        expect(Object.keys(answer).sort()).toEqual(['expiresAt', 'ok', 'token'])
        const stored = await storedController(t)
        expect(stored).not.toHaveProperty('lanIp')
        expect(stored).not.toHaveProperty('lanHostname')
    })

    test('a nonce cannot be used twice', async () => {
        const t = setup()
        const body = await registrationBody(t)
        expect((await post(t, '/controllers/register', body)).status).toBe(200)

        const replay = await post(t, '/controllers/register', body)

        expect(replay).toEqual({
            status: 401,
            body: { error: 'bad_challenge' },
        })
    })

    test('a replayed registration cannot bring back a deregistered Controller', async () => {
        const t = setup()
        const body = await registrationBody(t)
        expect((await post(t, '/controllers/register', body)).status).toBe(200)
        const deregistered = await t
            .withIdentity({
                subject: CONTROLLER_ID,
                issuer: CONTROLLER_JWT_ISSUER,
            })
            .fetch('/controllers/deregister', { method: 'POST' })
        expect(deregistered.status).toBe(200)

        const replay = await post(t, '/controllers/register', body)

        expect(replay).toEqual({
            status: 401,
            body: { error: 'bad_challenge' },
        })
        expect(await storedController(t)).toBeNull()
    })

    test('a nonce is spent by a failed attempt too', async () => {
        const t = setup()
        const nonce = await challenge(t)
        const failed = await register(t, { signWith: impostorSecret, nonce })
        expect(failed.status).toBe(403)

        const retry = await register(t, { nonce })

        expect(retry).toEqual({ status: 401, body: { error: 'bad_challenge' } })
    })

    test('a nonce Convex did not issue is refused', async () => {
        const t = setup()

        const attempt = await register(t, {
            nonce: b64urlEncode(new Uint8Array(32).fill(1)),
        })

        expect(attempt).toEqual({
            status: 401,
            body: { error: 'bad_challenge' },
        })
    })

    test('asking for challenges stores nothing, so nobody can use them up', async () => {
        const t = setup()
        await register(t)
        for (let i = 0; i < 50; i++) await challenge(t)

        expect(
            await t.run((ctx) =>
                ctx.db.query('spentControllerChallenges').collect()
            )
        ).toHaveLength(1)
        expect(
            (await post(t, '/controllers/session', await sessionBody(t))).status
        ).toBe(200)
    })

    test('an unsigned attempt does not learn which key a Controller ID is bound to', async () => {
        const t = setup()
        await register(t)
        const body = await registrationBody(t, { secret: impostorSecret })

        const attempt = await post(t, '/controllers/register', {
            ...body,
            signature: b64urlEncode(new Uint8Array(64)),
        })

        expect(attempt).toEqual({
            status: 403,
            body: { error: 'bad_signature' },
        })
    })

    test('a nonce expires within a minute', async () => {
        vi.useFakeTimers()
        const t = setup()
        const body = await registrationBody(t)
        vi.advanceTimersByTime(61_000)

        const late = await post(t, '/controllers/register', body)

        expect(late).toEqual({ status: 401, body: { error: 'bad_challenge' } })
    })

    test('a nonce issued for one Controller does not register another', async () => {
        const t = setup()
        const nonce = await challenge(t, OTHER_CONTROLLER_ID)

        const attempt = await register(t, { nonce })

        expect(attempt.status).toBe(401)
    })

    test('a Controller ID that is not one Core makes is refused', async () => {
        const t = setup()

        const { status, body } = await post(t, '/controllers/challenge', {
            controllerId: 'evil.example',
        })

        expect({ status, body }).toEqual({
            status: 400,
            body: { error: 'malformed' },
        })
    })

    test('an old random Controller ID is refused at every route', async () => {
        const t = setup()
        const nonce = await challenge(t)
        const registration = await registrationBody(t, { nonce })
        const session = await sessionBody(t)

        const attempts = [
            await post(t, '/controllers/challenge', {
                controllerId: OLD_FORMAT_CONTROLLER_ID,
            }),
            await post(t, '/controllers/register', {
                ...registration,
                controllerId: OLD_FORMAT_CONTROLLER_ID,
            }),
            await post(t, '/controllers/session', {
                ...session,
                controllerId: OLD_FORMAT_CONTROLLER_ID,
            }),
        ]

        for (const attempt of attempts) {
            expect(attempt).toEqual({
                status: 400,
                body: { error: 'malformed' },
            })
        }
    })
})

describe('Getting a Controller session', () => {
    test('a signature over a fresh nonce gets a Controller session', async () => {
        const t = setup()
        await register(t)

        const { status, body } = await post(
            t,
            '/controllers/session',
            await sessionBody(t)
        )

        expect(status).toBe(200)
        expect(decodeJwt(body.token).sub).toBe(CONTROLLER_ID)
        expect(body.expiresAt).toBeGreaterThan(Date.now())
    })

    test('a signature by any other key is refused', async () => {
        const t = setup()
        await register(t)

        const attempt = await post(
            t,
            '/controllers/session',
            await sessionBody(t, { secret: impostorSecret })
        )

        expect(attempt).toEqual({
            status: 403,
            body: { error: 'bad_signature' },
        })
    })

    test('a reused nonce is refused', async () => {
        const t = setup()
        await register(t)
        const body = await sessionBody(t)
        expect((await post(t, '/controllers/session', body)).status).toBe(200)

        const replay = await post(t, '/controllers/session', body)

        expect(replay).toEqual({
            status: 401,
            body: { error: 'bad_challenge' },
        })
    })

    test('an unregistered Controller gets no session', async () => {
        const t = setup()

        const attempt = await post(
            t,
            '/controllers/session',
            await sessionBody(t)
        )

        expect(attempt).toEqual({
            status: 404,
            body: { error: 'unknown_controller' },
        })
    })

    test('a refusal echoes nothing it was sent', async () => {
        const t = setup()
        await register(t)
        const body = await sessionBody(t, { secret: impostorSecret })

        const attempt = await post(t, '/controllers/session', body)

        const text = JSON.stringify(attempt.body)
        expect(text).not.toContain(body.nonce)
        expect(text).not.toContain(body.signature)
    })
})

describe('A restored Home retires the Controller instance it replaced (NEM-147)', () => {
    test('a session states the identity epoch it runs at', async () => {
        const t = setup()
        await register(t)
        await publishedUnderEpoch(t, 2)

        const { status, body } = await post(
            t,
            '/controllers/session',
            await sessionBody(t, { identityEpoch: 2 })
        )

        expect(status).toBe(200)
        expect(decodeJwt(body.token).identityEpoch).toBe(2)
    })

    test('an instance at an older epoch than the Controller last signed under gets no session', async () => {
        const t = setup()
        await register(t)
        await publishedUnderEpoch(t, 2)

        for (const identityEpoch of [1, undefined]) {
            const attempt = await post(
                t,
                '/controllers/session',
                await sessionBody(t, { identityEpoch })
            )
            expect(attempt).toEqual({
                status: 409,
                body: { error: 'retired_epoch' },
            })
        }
        const registered = await post(t, '/controllers/register', {
            ...(await registrationBody(t)),
            identityEpoch: 1,
        })
        expect(registered).toEqual({
            status: 409,
            body: { error: 'retired_epoch' },
        })
    })

    test('an epoch that is not a positive whole number is malformed', async () => {
        const t = setup()
        await register(t)

        for (const identityEpoch of [0, 1.5, -1]) {
            const attempt = await post(
                t,
                '/controllers/session',
                await sessionBody(t, { identityEpoch })
            )
            expect(attempt.status).toBe(400)
        }
    })

    test('a session the retired instance already holds is refused at every Controller endpoint', async () => {
        const t = setup()
        await register(t)
        await publishedUnderEpoch(t, 2)
        const retired = t.withIdentity({
            subject: CONTROLLER_ID,
            issuer: CONTROLLER_JWT_ISSUER,
            identityEpoch: 1,
        })
        const restored = t.withIdentity({
            subject: CONTROLLER_ID,
            issuer: CONTROLLER_JWT_ISSUER,
            identityEpoch: 2,
        })

        for (const [path, body] of [
            ['/relay/pending', {}],
            ['/relay/respond', { sealed: {} }],
            ['/membership/publish', { signed: {} }],
            ['/invitations/publish', { signed: {} }],
            ['/controllers/claim-window', { open: false }],
            ['/controllers/deregister', {}],
        ] as const) {
            expect(await post(retired, path, body), path).toEqual({
                status: 409,
                body: { error: 'retired_epoch' },
            })
        }
        expect((await post(restored, '/relay/pending', {})).status).toBe(200)
        expect(await storedController(t)).not.toBeNull()
    })
})

describe('Controller endpoints need a Controller session', () => {
    const endpoints = [
        ['/relay/pending', { controllerId: CONTROLLER_ID }],
        ['/relay/respond', { sealed: {} }],
        ['/membership/publish', { signed: {} }],
    ] as const

    for (const [path, body] of endpoints) {
        test(`${path} refuses a call without a Controller session`, async () => {
            const t = setup()
            await register(t)

            expect(await post(t, path, body)).toEqual({
                status: 401,
                body: { error: 'unauthorized' },
            })
        })

        test(`${path} refuses an Account session`, async () => {
            const t = setup()
            await register(t)
            const account = t.withIdentity({
                subject: CONTROLLER_ID,
                issuer: 'https://clerk.nemu.test',
            })

            expect((await post(account, path, body)).status).toBe(401)
        })
    }

    test('/relay/pending serves the session Controller, whatever the body names', async () => {
        const t = setup()
        await register(t)
        const other = t.withIdentity({
            subject: OTHER_CONTROLLER_ID,
            issuer: CONTROLLER_JWT_ISSUER,
        })

        const attempt = await post(other, '/relay/pending', {
            controllerId: CONTROLLER_ID,
        })

        expect(attempt).toEqual({
            status: 404,
            body: { error: 'Controller not found' },
        })
    })

    test('the registration secret is gone', async () => {
        vi.stubEnv('CONTROLLER_REGISTRATION_SECRET', 'public-default')
        const t = setup()
        await register(t)

        const attempt = await post(t, '/relay/pending', {
            controllerId: CONTROLLER_ID,
            registrationSecret: 'public-default',
        })

        expect(attempt.status).toBe(401)
    })
})
