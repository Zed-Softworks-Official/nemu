// NEM-122: the Controller makes and keeps its LAN TLS key. It sends a CSR
// with its Controller session; Convex orders the certificate for it and
// returns the chain, and never makes or sees a private key. Certificates
// whose keys Convex made are revoked once the Controller has its own.

import rateLimiter from '@convex-dev/rate-limiter/test'
import * as x509 from '@peculiar/x509'
import { convexTest } from 'convex-test'
import { describe, expect, test } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { leafFingerprint } from '../lib/csr'
import { internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const CONTROLLER_ID = 'nemu_0123456789abcdef'
const HOSTNAME = 'nemu-0123456789abcdef.lan.nemu.sh'
const OTHER_HOSTNAME = 'nemu-fedcba9876543210.lan.nemu.sh'
const P256 = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
/** A stand-in chain: its fingerprint is all the tests read. */
const CSR_CERT =
    '-----BEGIN CERTIFICATE-----\nAAEC\n-----END CERTIFICATE-----\n'

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

async function seedController(
    t: TestConvex,
    fields: Record<string, unknown> = {}
) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId: CONTROLLER_ID,
            publicKey: 'public-key',
            name: 'Home',
            registeredAt: Date.now(),
            lanIp: '192.168.1.20',
            lanHostname: HOSTNAME,
            ...fields,
        })
    })
}

async function controller(t: TestConvex) {
    return await t.run((ctx) =>
        ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', CONTROLLER_ID)
            )
            .unique()
    )
}

async function csrFor(hostname: string) {
    const keys = (await crypto.subtle.generateKey(P256, true, [
        'sign',
        'verify',
    ])) as CryptoKeyPair
    const request = await x509.Pkcs10CertificateRequestGenerator.create({
        name: `CN=${hostname}`,
        keys,
        signingAlgorithm: P256,
        extensions: [
            new x509.SubjectAlternativeNameExtension([
                { type: 'dns', value: hostname },
            ]),
        ],
    })
    return request.toString('pem')
}

async function post(
    t: TestConvex,
    path: string,
    body: unknown,
    session = true
) {
    const caller = session
        ? t.withIdentity({
              subject: CONTROLLER_ID,
              issuer: CONTROLLER_JWT_ISSUER,
          })
        : t
    const response = await caller.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
}

async function scheduled(t: TestConvex) {
    return await t.run(async (ctx) =>
        (await ctx.db.system.query('_scheduled_functions').collect()).map(
            (job) => job.name
        )
    )
}

describe('Sending a CSR', () => {
    test('a CSR for the Controller hostname is kept and ordered', async () => {
        const t = setup()
        await seedController(t)
        const csrPem = await csrFor(HOSTNAME)

        expect(await post(t, '/controllers/tls/csr', { csrPem })).toEqual({
            status: 202,
            body: { ok: true },
        })

        expect((await controller(t))?.tlsCsrPem).toBe(csrPem)
        expect(await scheduled(t)).toContain('acmeActions:issueForController')
    })

    test("a CSR for another Controller's hostname is refused", async () => {
        const t = setup()
        await seedController(t)

        expect(
            await post(t, '/controllers/tls/csr', {
                csrPem: await csrFor(OTHER_HOSTNAME),
            })
        ).toEqual({ status: 400, body: { error: 'wrong_hostname' } })
        expect((await controller(t))?.tlsCsrPem).toBeUndefined()
    })

    test('a CSR needs a Controller session', async () => {
        const t = setup()
        await seedController(t)

        expect(
            await post(
                t,
                '/controllers/tls/csr',
                { csrPem: await csrFor(HOSTNAME) },
                false
            )
        ).toEqual({ status: 401, body: { error: 'unauthorized' } })
    })

    test('a Controller without a LAN hostname cannot order one', async () => {
        const t = setup()
        await seedController(t, { lanIp: undefined, lanHostname: undefined })

        expect(
            await post(t, '/controllers/tls/csr', {
                csrPem: await csrFor(HOSTNAME),
            })
        ).toEqual({ status: 409, body: { error: 'no_lan_hostname' } })
    })
})

describe('Reading the certificate', () => {
    test('only the hostname, until a certificate from a CSR is issued', async () => {
        const t = setup()
        await seedController(t, {
            tlsCertPem: 'legacy-cert',
            tlsKeyPem: 'legacy-key',
            tlsExpiresAt: Date.now() + 1000,
        })

        expect(await post(t, '/controllers/tls', {})).toEqual({
            status: 200,
            body: { hostname: HOSTNAME },
        })
    })

    test('issuing from a CSR deletes the key Convex made and keeps its certificate for revocation', async () => {
        const t = setup()
        await seedController(t, {
            tlsCertPem: 'legacy-cert',
            tlsKeyPem: 'legacy-key',
            tlsExpiresAt: Date.now() + 1000,
            tlsCsrPem: 'csr',
        })
        const expiresAt = Date.now() + 90 * 24 * 60 * 60 * 1000

        await t.mutation(internal.controllers.saveIssuedCertificate, {
            controllerId: CONTROLLER_ID,
            csrPem: 'csr',
            certPem: CSR_CERT,
            expiresAt,
            lanHostname: HOSTNAME,
        })

        const row = await controller(t)
        expect(row).toMatchObject({
            tlsCertPem: CSR_CERT,
            tlsExpiresAt: expiresAt,
            legacyTlsCertPem: 'legacy-cert',
        })
        expect(row?.tlsKeyPem).toBeUndefined()
        expect(row?.tlsCsrPem).toBeUndefined()

        // Fetching the new certificate does not retire the old one: the
        // Controller may still be serving it.
        expect(await post(t, '/controllers/tls', {})).toEqual({
            status: 200,
            body: { hostname: HOSTNAME, certPem: CSR_CERT, expiresAt },
        })
        expect(await scheduled(t)).not.toContain(
            'acmeActions:revokeLegacyCertificate'
        )

        // Reporting it installed does.
        await post(t, '/controllers/tls', {
            installedFingerprint: await leafFingerprint(CSR_CERT),
        })
        expect(await scheduled(t)).toContain(
            'acmeActions:revokeLegacyCertificate'
        )
    })

    test('a CSR that arrives during an order is not cleared by that order', async () => {
        const t = setup()
        await seedController(t, { tlsCsrPem: 'renewal-csr' })

        await t.mutation(internal.controllers.saveIssuedCertificate, {
            controllerId: CONTROLLER_ID,
            csrPem: 'first-csr',
            certPem: CSR_CERT,
            expiresAt: Date.now() + 1000,
            lanHostname: HOSTNAME,
        })

        expect((await controller(t))?.tlsCsrPem).toBe('renewal-csr')
        // And it is ordered straight away, not at the next daily round.
        expect(await scheduled(t)).toContain('acmeActions:issueForController')
    })

    test('no response ever carries a private key', async () => {
        const t = setup()
        await seedController(t, {
            tlsCertPem: 'csr-cert',
            tlsExpiresAt: Date.now() + 1000,
        })

        const { body } = await post(t, '/controllers/tls', {})

        expect(Object.keys(body).sort()).toEqual([
            'certPem',
            'expiresAt',
            'hostname',
        ])
    })

    test('reading needs a Controller session', async () => {
        const t = setup()
        await seedController(t)

        expect((await post(t, '/controllers/tls', {}, false)).status).toBe(401)
    })
})

describe('Ordering', () => {
    test('one order at a time runs for the waiting CSR', async () => {
        const t = setup()
        await seedController(t, { tlsCsrPem: 'csr' })
        const claim = (csrPem: string) =>
            t.mutation(internal.controllers.beginOrder, {
                controllerId: CONTROLLER_ID,
                csrPem,
            })

        expect(await claim('csr')).toBe(true)
        expect(await claim('csr')).toBe(false)
        expect(await claim('another-csr')).toBe(false)

        // A failed order releases its claim, so the cron can try again.
        await t.mutation(internal.controllers.endOrder, {
            controllerId: CONTROLLER_ID,
        })
        expect(await claim('csr')).toBe(true)
    })

    test('the Controller sees which CSR is waiting, so it does not resend it', async () => {
        const t = setup()
        await seedController(t, { tlsCsrPem: 'waiting-csr' })

        expect(await post(t, '/controllers/tls', {})).toEqual({
            status: 200,
            body: { hostname: HOSTNAME, pendingCsrPem: 'waiting-csr' },
        })
    })
})

describe('Retiring keys Convex made', () => {
    test('the migration deletes every key and keeps the certificate for revocation', async () => {
        const t = setup()
        await seedController(t, {
            tlsCertPem: 'legacy-cert',
            tlsKeyPem: 'legacy-key',
            tlsExpiresAt: Date.now() + 1000,
        })

        expect(
            await t.mutation(internal.migrations.retireLegacyTlsKeys, {})
        ).toBe(1)

        const row = await controller(t)
        expect(row?.tlsKeyPem).toBeUndefined()
        expect(row?.tlsCertPem).toBeUndefined()
        expect(row?.legacyTlsCertPem).toBe('legacy-cert')
    })
})
