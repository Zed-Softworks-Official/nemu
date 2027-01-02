import rateLimiter from '@convex-dev/rate-limiter/test'
import {
    b64urlEncode,
    ed25519PublicKey,
    ed25519Signer,
    hexEncode,
    issueGrant,
    openResponse,
    type RequestKeys,
    type SealedRequest,
    sealRequest,
    sealResponse,
    utf8Encode,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { convexTest } from 'convex-test'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { standingFields } from '../lib/plans'
import { SETUP_TTL_MS } from '../lib/setup'
import { api, internal } from './_generated/api'
import { RETIRED_CONTROLLER_FIELDS } from './migrations'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const CONTROLLER_ID = 'nemu_0123456789abcdef'
const ACCESS_CLIENT_ID = 'access-client-1'
const USER_ID = 'user_2abc'

const ALLOWED_FIELDS: Record<string, string[]> = {
    controllers: ['controllerId', 'publicKey', 'name', 'registeredAt'],
    spentControllerChallenges: ['controllerId', 'nonce', 'expiresAt'],
    membershipRoutes: [
        'controllerId',
        'identityEpoch',
        'membershipId',
        'accountId',
        'state',
        'role',
        'sequence',
        'accessClientIds',
        'signature',
    ],
    invitations: [
        'controllerId',
        'identityEpoch',
        'invitationId',
        'email',
        'state',
        'sequence',
        'signature',
    ],
    relayMessages: [
        'kind',
        'controllerId',
        'identityEpoch',
        'accessClientId',
        'requestId',
        'counter',
        'expiresAt',
        'enc',
        'ciphertext',
        'signature',
        'deleteAt',
    ],
    setupOffers: [
        'controllerId',
        'accountId',
        'accountEmail',
        'offer',
        'answer',
        'deleteAt',
    ],
    openClaimWindows: ['controllerId', 'publicNetwork', 'expiresAt'],
    accountPlans: [
        'accountId',
        'plan',
        'endsAt',
        'next',
        'subscription',
        'eventAt',
        'updatedAt',
    ],
    deletedAccounts: ['accountId', 'deletedAt', 'polarPending'],
    hostedHomes: ['accountId', 'controllerId', 'rank'],
    trials: ['controllerId', 'startedAt', 'endsAt'],
    cloudBackupHomes: ['controllerId', 'optedIn', 'lapsedAt'],
    cloudBackups: [
        'controllerId',
        'createdAt',
        'bytes',
        'platformVersion',
        'keyGeneration',
        'storageId',
    ],
    cloudBackupGrants: [
        'tokenHash',
        'backupId',
        'forControllerId',
        'expiresAt',
        'usedAt',
    ],
    healthPushTokens: [
        'accountId',
        'controllerId',
        'accessClientId',
        'expoPushToken',
    ],
    homeUsage: [
        'controllerId',
        'month',
        'coverage',
        'relayRequests',
        'relayRequestBytes',
        'relayResponses',
        'relayResponseBytes',
        'relayPushes',
        'relayPushBytes',
        'relayReads',
        'relayAcknowledgements',
        'relayAcknowledgementsWithoutReads',
        'backupUploads',
        'backupUploadBytes',
        'backupDownloadsOffered',
        'backupDownloads',
        'backupDownloadBytes',
        'backupByteDays',
        'homeDays',
    ],
    usageMonths: ['month', 'daysMeasured'],
}

const NOT_CREDENTIALS = new Set([
    'cloudBackupGrants.tokenHash',
    'healthPushTokens.expoPushToken',
])

const KEY_NAME = /key|recovery|secret|seed|wrap/i

const NOT_KEYS = new Set([
    'controllers.publicKey',
    'cloudBackups.keyGeneration',
])

const CREDENTIAL_NAME = /token|session|grant|password|secret|bearer/i

function tableFields(name: string): string[] {
    const table = schema.tables[name as keyof typeof schema.tables]
    const validator = table.validator as unknown as {
        fields?: Record<string, unknown>
    }
    return Object.keys(validator.fields ?? {})
}

const RETIRED_FIELDS: Record<string, readonly string[]> = {
    controllers: RETIRED_CONTROLLER_FIELDS,
}

const LAN_TLS_NAME =
    /\b(lanIp|lanHostname|tlsCertPem|tlsExpiresAt|tlsCsrPem|tlsOrderStartedAt|legacyTlsCertPem|tlsKeyPem|acmeAccounts?|accountKeyPem)\b/

const SOURCES = import.meta.glob(['./**/*.ts', '../lib/**/*.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('Convex tables', () => {
    test('hold only the fields the privacy rule allows', () => {
        expect(Object.keys(schema.tables).sort()).toEqual(
            Object.keys(ALLOWED_FIELDS).sort()
        )
        for (const [name, allowed] of Object.entries(ALLOWED_FIELDS)) {
            expect(tableFields(name).sort(), name).toEqual(
                [...allowed, ...(RETIRED_FIELDS[name] ?? [])].sort()
            )
        }
    })

    test('keep no payment details about a Plan, only what the Plan page shows', () => {
        const { next, subscription } = standingFields
        expect(Object.keys(next.fields).sort()).toEqual(['interval', 'plan'])
        expect(Object.keys(subscription.fields).sort()).toEqual([
            'interval',
            'periodEnd',
            'status',
        ])
    })

    test('no function writes a LAN address, hostname, certificate or ACME record', () => {
        const writers = Object.entries(SOURCES)
            .filter(
                ([path, source]) =>
                    !/\.test\.ts$|\/_generated\/|\/schema\.ts$|\/migrations\.ts$/.test(
                        path
                    ) && LAN_TLS_NAME.test(source)
            )
            .map(([path]) => path)

        expect(writers).toEqual([])
    })

    test('have no field named like a credential', () => {
        for (const name of Object.keys(schema.tables)) {
            for (const field of tableFields(name)) {
                if (NOT_CREDENTIALS.has(`${name}.${field}`)) continue
                expect(CREDENTIAL_NAME.test(field), `${name}.${field}`).toBe(
                    false
                )
            }
        }
    })

    test('have no field that could hold a Backup key or Recovery Key', () => {
        for (const name of Object.keys(schema.tables)) {
            for (const field of tableFields(name)) {
                if (NOT_KEYS.has(`${name}.${field}`)) continue
                if (RETIRED_FIELDS[name]?.includes(field)) continue
                expect(KEY_NAME.test(field), `${name}.${field}`).toBe(false)
            }
        }
    })
})

describe('A sealed Relay exchange', () => {
    test('leaves nothing in any table that authenticates as an Access Client', async () => {
        const t = convexTest(schema, modules)
        rateLimiter.register(t)
        const client = t.withIdentity({
            subject: USER_ID,
            issuer: 'https://clerk.nemu.test',
        })
        const controller = t.withIdentity({
            subject: CONTROLLER_ID,
            issuer: CONTROLLER_JWT_ISSUER,
        })

        const signingSecret = new Uint8Array(32).fill(21)
        const encryptionSecret = new Uint8Array(32).fill(22)
        const controllerSigningSecret = new Uint8Array(32).fill(23)
        const controllerEncryptionSecret = new Uint8Array(32).fill(24)
        const controllerSigningKey = ed25519PublicKey(controllerSigningSecret)
        const grant = await issueGrant(
            {
                controllerId: CONTROLLER_ID,
                accessClientId: ACCESS_CLIENT_ID,
                membershipId: 'membership-1',
                signingKey: ed25519PublicKey(signingSecret),
                encryptionKey: x25519PublicKey(encryptionSecret),
                issuedAt: 1_800_000_000,
            },
            ed25519Signer(controllerSigningSecret)
        )
        await t.run(async (ctx) => {
            await ctx.db.insert('controllers', {
                controllerId: CONTROLLER_ID,
                publicKey: b64urlEncode(controllerSigningKey),
                name: 'Home',
                registeredAt: Date.now(),
            })
            await ctx.db.insert('membershipRoutes', {
                controllerId: CONTROLLER_ID,
                identityEpoch: 1,
                membershipId: 'membership-1',
                accountId: USER_ID,
                state: 'active',
                sequence: 1,
                accessClientIds: [ACCESS_CLIENT_ID],
                signature: 'signature',
            })
        })

        vi.spyOn(Math, 'random').mockReturnValue(0)
        const header = {
            controllerId: CONTROLLER_ID,
            identityEpoch: 1,
            accessClientId: ACCESS_CLIENT_ID,
            requestId: 'privacy-check',
            counter: 1,
            expiresAt: Date.now() + 20_000,
        }
        const request = JSON.stringify({ type: 'getSession' })
        const { sealed, keys } = await sealRequest({
            header,
            plaintext: utf8Encode(request),
            controllerEncryptionKey: x25519PublicKey(
                controllerEncryptionSecret
            ),
            accessClientSigner: ed25519Signer(signingSecret),
        })
        await client.mutation(api.relay.send, { sealed })
        const whileWaiting = await everyRow(t)

        const pending = (await controller.query(
            api.relay.pendingForMe,
            {}
        )) as SealedRequest[]
        expect(pending).toHaveLength(1)
        const reply = JSON.stringify({ type: 'session', role: 'owner' })
        const response = await sealResponse({
            request: sealed,
            keys,
            plaintext: utf8Encode(reply),
            controllerSigner: ed25519Signer(controllerSigningSecret),
        })
        await controller.mutation(api.relay.respondAsController, {
            sealed: response,
        })
        const answered = await client.query(api.relay.responses, {
            controllerId: CONTROLLER_ID,
            accessClientId: ACCESS_CLIENT_ID,
            requestIds: [header.requestId],
        })
        expect(answered).toHaveLength(1)
        const [delivered] = answered
        if (!delivered) throw new Error('no response')
        expect(
            new TextDecoder().decode(
                openResponse({
                    sealed: delivered.sealed as typeof response,
                    request: sealed,
                    keys,
                    controllerSigningKey,
                })
            )
        ).toBe(reply)

        const afterReply = whileWaiting + (await everyRow(t))
        await client.mutation(api.relay.acknowledge, {
            messageIds: [delivered._id],
            reads: 1,
        })
        const usage = await t.run((ctx) => ctx.db.query('homeUsage').collect())
        expect(usage).toHaveLength(1)
        for (const [name, value] of Object.entries(usage[0] ?? {})) {
            if (name.startsWith('_') || typeof value === 'number') continue
            expect([CONTROLLER_ID, 'free', value.slice(0, 7)], name).toContain(
                value
            )
        }

        const stored = afterReply + (await everyRow(t))
        expect(stored).toContain(sealed.ciphertext)
        expect(stored).toContain(response.ciphertext)

        const secrets: Array<[string, Uint8Array | string]> = [
            ['Access Client signing key', signingSecret],
            ['Access Client encryption key', encryptionSecret],
            ['Controller signing key', controllerSigningSecret],
            ['Controller encryption key', controllerEncryptionSecret],
            ...responseKeys(keys),
        ]
        for (const [label, secret] of secrets) {
            for (const encoded of encodings(secret)) {
                expect(stored.includes(encoded), label).toBe(false)
            }
        }
        for (const [label, text] of [
            ['Access grant', grant],
            ['request plaintext', request],
            ['reply plaintext', reply],
        ] as const) {
            expect(stored.includes(text), label).toBe(false)
        }
        expect(
            CREDENTIAL_NAME.test(
                fieldNames(JSON.parse(whileWaiting)) +
                    fieldNames(JSON.parse(await everyRow(t)))
            )
        ).toBe(false)
    })
})

describe('Connection setup', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    test('leaves no offer, answer or public IP behind once it is over', async () => {
        vi.useFakeTimers()
        const t = convexTest(schema, modules)
        rateLimiter.register(t)
        const client = t.withIdentity({
            subject: USER_ID,
            issuer: 'https://clerk.nemu.test',
        })
        const controller = t.withIdentity({
            subject: CONTROLLER_ID,
            issuer: CONTROLLER_JWT_ISSUER,
        })
        await t.run(async (ctx) => {
            await ctx.db.insert('controllers', {
                controllerId: CONTROLLER_ID,
                publicKey: 'public-key',
                name: 'Home',
                registeredAt: Date.now(),
            })
        })
        const publicIp = '203.0.113.7'
        const offer = 'v=0 offer-with-a-host-candidate'
        const answer = 'signed-answer-with-a-host-candidate'

        await controller.fetch('/controllers/claim-window', {
            method: 'POST',
            headers: { 'X-Forwarded-For': publicIp },
            body: JSON.stringify({
                open: true,
                closesAt: Date.now() + 10 * 60_000,
            }),
        })
        const setupId = await client.mutation(api.setup.postOffer, {
            controllerId: CONTROLLER_ID,
            offer,
        })
        await controller.mutation(api.setup.answerAsController, {
            setupId,
            answer,
        })
        const during = await everyRow(t)
        for (const value of [publicIp, offer, answer]) {
            expect(during).toContain(value)
        }
        expect(CREDENTIAL_NAME.test(fieldNames(JSON.parse(during)))).toBe(false)

        await controller.fetch('/controllers/claim-window', {
            method: 'POST',
            body: JSON.stringify({ open: false }),
        })
        vi.advanceTimersByTime(SETUP_TTL_MS + 1)
        await t.mutation(internal.setup.cleanup, {})

        const after = await everyRow(t)
        for (const value of [publicIp, offer, answer]) {
            expect(after.includes(value), value).toBe(false)
        }
    })
})

describe('A deleted Home', () => {
    test('leaves only its Trial record', async () => {
        const t = convexTest(schema, modules)
        rateLimiter.register(t)
        const startedAt = Date.now()
        const trial = {
            controllerId: CONTROLLER_ID,
            startedAt,
            endsAt: startedAt + 30 * 24 * 60 * 60 * 1000,
        }
        await t.run(async (ctx) => {
            await ctx.db.insert('controllers', {
                controllerId: CONTROLLER_ID,
                publicKey: 'public-key',
                name: 'Home',
                registeredAt: startedAt,
            })
            await ctx.db.insert('membershipRoutes', {
                controllerId: CONTROLLER_ID,
                identityEpoch: 1,
                membershipId: 'membership-1',
                accountId: USER_ID,
                state: 'active',
                role: 'owner',
                sequence: 1,
                accessClientIds: [ACCESS_CLIENT_ID],
                signature: 'signature',
            })
            await ctx.db.insert('cloudBackupHomes', {
                controllerId: CONTROLLER_ID,
                optedIn: true,
            })
            await ctx.db.insert('hostedHomes', {
                accountId: USER_ID,
                controllerId: CONTROLLER_ID,
                rank: 0,
            })
            await ctx.db.insert('trials', trial)
        })
        vi.spyOn(Math, 'random').mockReturnValue(0)
        await t.mutation(internal.relay.respondInternal, {
            controllerId: CONTROLLER_ID,
            sealed: {
                header: {
                    controllerId: CONTROLLER_ID,
                    identityEpoch: 1,
                    accessClientId: ACCESS_CLIENT_ID,
                    requestId: 'last',
                },
                ciphertext: 'ciphertext',
                signature: 'signature',
            },
        })
        expect(
            await t.run((ctx) => ctx.db.query('homeUsage').collect())
        ).toHaveLength(1)

        const response = await t
            .withIdentity({
                subject: CONTROLLER_ID,
                issuer: CONTROLLER_JWT_ISSUER,
            })
            .fetch('/controllers/deregister', { method: 'POST' })

        expect(response.status).toBe(200)
        expect(JSON.parse(await everyRow(t))).toEqual([
            {
                _id: expect.any(String),
                _creationTime: expect.any(Number),
                ...trial,
            },
        ])
    })
})

async function everyRow(t: ReturnType<typeof convexTest>): Promise<string> {
    return await t.run(async (ctx) => {
        const rows: unknown[] = []
        for (const name of Object.keys(schema.tables)) {
            rows.push(
                ...(await ctx.db
                    .query(name as keyof typeof schema.tables)
                    .collect())
            )
        }
        return JSON.stringify(rows)
    })
}

function responseKeys(keys: RequestKeys): Array<[string, Uint8Array]> {
    return [
        ['response key', keys.responseKey],
        ['push key', keys.pushKey],
    ]
}

function encodings(secret: Uint8Array | string): string[] {
    if (typeof secret === 'string') return [secret]
    return [
        b64urlEncode(secret),
        btoa(String.fromCharCode(...secret)),
        hexEncode(secret),
    ]
}

function fieldNames(value: unknown): string {
    if (Array.isArray(value)) return value.map(fieldNames).join(' ')
    if (value && typeof value === 'object') {
        return Object.entries(value)
            .map(([key, inner]) => `${key} ${fieldNames(inner)}`)
            .join(' ')
    }
    return ''
}

const SECRET_KEY_OPERATION =
    /^((sign|seal|open|issue)[A-Z]\w*|\w*Signer|\w*[Ss]ecret\w*|\w*PublicKey|cpace\w*|hpke\w*|deriveLocal\w*)$/

function relayCryptoImports(source: string): string[] {
    return [
        ...source.matchAll(
            /import\s*\{([^}]*)\}\s*from\s*'@nemu\/protocol\/relay-crypto'/g
        ),
    ].flatMap(([, names]) =>
        (names ?? '')
            .split(',')
            .map((name) => name.replace(/^\s*type\s+/, '').trim())
            .filter(Boolean)
    )
}

describe('Convex keys', () => {
    test('no Convex code signs, seals or opens anything', () => {
        const uses = Object.entries(SOURCES)
            .filter(([path]) => !/\.test\.ts$|\/_generated\//.test(path))
            .flatMap(([path, source]) =>
                relayCryptoImports(source as string)
                    .filter((name) => SECRET_KEY_OPERATION.test(name))
                    .map((name) => `${path}: ${name}`)
            )

        expect(uses).toEqual([])
    })
})
