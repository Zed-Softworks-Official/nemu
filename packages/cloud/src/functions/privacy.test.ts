// Privacy check (NEM-131): nothing Convex stores can authenticate as an
// Access Client. Access Clients authenticate with private keys that never
// leave the device, by signing each sealed request, on a Local link or over
// the Relay. Bearer tokens are gone, and Convex holds no table for them.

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
import { SETUP_TTL_MS } from '../lib/setup'
import { api, internal } from './_generated/api'
import { RETIRED_CONTROLLER_FIELDS } from './migrations'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const CONTROLLER_ID = 'nemu_0123456789abcdef'
const ACCESS_CLIENT_ID = 'access-client-1'
const USER_ID = 'user_2abc'

/**
 * Every field each Convex table may hold. Adding a field means adding it
 * here, which is the point: a credential cannot slip into a table unseen.
 */
const ALLOWED_FIELDS: Record<string, string[]> = {
    controllers: ['controllerId', 'publicKey', 'name', 'registeredAt'],
    /** Used challenge nonces (NEM-134); not credentials. */
    spentControllerChallenges: ['controllerId', 'nonce', 'expiresAt'],
    membershipRoutes: [
        'controllerId',
        'identityEpoch',
        'membershipId',
        'accountId',
        'state',
        /** Signed by the Controller, for Cloud backup entitlement (NEM-462). */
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
    /**
     * Connection-setup offers and answers (ADR-0044): short-lived traffic
     * metadata and the poster's identity reference, deleted within minutes.
     */
    setupOffers: [
        'controllerId',
        'accountId',
        'accountEmail',
        'offer',
        'answer',
        'deleteAt',
    ],
    /** A public network, kept only while the Claim window is open. */
    openClaimWindows: ['controllerId', 'publicNetwork', 'expiresAt'],
    /**
     * An Account's Clerk Plan (NEM-462), and when Clerk created the event
     * that set it, so an older event never replaces it (NEM-486).
     */
    accountPlans: ['accountId', 'plan', 'eventAt', 'updatedAt'],
    /**
     * When Clerk deleted an Account, so a late Plan event can't bring its
     * Plan back (NEM-493). Nothing else about the Account.
     */
    deletedAccounts: ['accountId', 'deletedAt'],
    /** Whether an Owner switched Cloud backup on, and when it lapsed. */
    cloudBackupHomes: ['controllerId', 'optedIn', 'lapsedAt'],
    /**
     * A Cloud backup: creation time, size, Release and Backup key
     * generation (ADR-0050 amends ADR-0011), and where its sealed archive
     * is stored. Never a key.
     */
    cloudBackups: [
        'controllerId',
        'createdAt',
        'bytes',
        'platformVersion',
        'keyGeneration',
        'storageId',
    ],
    /** A one-time download grant: only a hash of its token. */
    cloudBackupGrants: [
        'tokenHash',
        'backupId',
        'forControllerId',
        'expiresAt',
        'usedAt',
    ],
}

/**
 * Fields whose name looks like a credential but that cannot be used as one:
 * a grant's token is kept only as a SHA-256, so a database read cannot
 * redeem it.
 */
const NOT_CREDENTIALS = new Set(['cloudBackupGrants.tokenHash'])

/** Names that could hold a Backup key or Recovery Key. */
const KEY_NAME = /key|recovery|secret|seed|wrap/i

/** Field names allowed despite matching KEY_NAME: not keys. */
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

/**
 * Fields the schema keeps only so rows written before NEM-338 still match
 * it (ADR-0044): a LAN address, a LAN hostname, and LAN certificates, CSRs
 * and keys. `migrations:clearLanTlsFields` clears them; nothing else may
 * write them.
 */
const RETIRED_FIELDS: Record<string, readonly string[]> = {
    controllers: RETIRED_CONTROLLER_FIELDS,
}

/** Names that would put a LAN address, hostname, certificate or ACME record in Convex. */
const LAN_TLS_NAME =
    /\b(lanIp|lanHostname|tlsCertPem|tlsExpiresAt|tlsCsrPem|tlsOrderStartedAt|legacyTlsCertPem|tlsKeyPem|acmeAccounts?|accountKeyPem)\b/

/** Every Convex function and library source, apart from tests. */
const SOURCES = import.meta.glob(['./**/*.ts', '../lib/**/*.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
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

    test('the certificate routes for Controllers are gone', async () => {
        const t = convexTest(schema, modules)
        const controller = t.withIdentity({
            subject: CONTROLLER_ID,
            issuer: CONTROLLER_JWT_ISSUER,
        })

        for (const path of ['/controllers/tls', '/controllers/tls/csr']) {
            const response = await controller.fetch(path, {
                method: 'POST',
                body: JSON.stringify({ csrPem: 'csr' }),
            })
            expect(response.status, path).toBe(404)
        }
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

    test('have no session mint functions or table', () => {
        expect(
            Object.keys(modules).some((path) => /sessionMint/.test(path))
        ).toBe(false)
        expect(Object.keys(schema.tables)).not.toContain('sessionMints')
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

        // The Access Client's and Controller's keys. Only public halves are
        // ever given to Convex.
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
        // The response deletes the request, so look at the mailbox both
        // while the request waits and after it is answered.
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
        // The client still reads its reply: the check below is not vacuous.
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

        const stored = whileWaiting + (await everyRow(t))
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

/**
 * Anything that signs, seals, opens or derives from a secret key. Convex
 * only verifies what the Controller and Access Clients sign (ADR-0005,
 * ADR-0009), and it never opens a Relay envelope (ADR-0001).
 */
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
