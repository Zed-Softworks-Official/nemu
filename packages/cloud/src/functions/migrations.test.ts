import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const NEW_ID = 'nemu_25d5ba67a8c15121c405e90e7fdffe80'

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(() => {
    vi.useRealTimers()
})

const RETIRED_CONTROLLER_FIELDS = {
    lanIp: '192.168.1.20',
    lanHostname: 'nemu-25d5ba67a8c15121c405e90e7fdffe80.lan.nemu.sh',
    tlsCertPem: '-----BEGIN CERTIFICATE-----',
    tlsExpiresAt: 1_900_000_000_000,
    tlsCsrPem: '-----BEGIN CERTIFICATE REQUEST-----',
    tlsOrderStartedAt: 1_800_000_000_000,
    legacyTlsCertPem: '-----BEGIN CERTIFICATE----- legacy',
    tlsKeyPem: '-----BEGIN PRIVATE KEY-----',
}

describe('Clearing LAN certificate fields', () => {
    test('clears every LAN address, hostname, certificate and key, and keeps the Controller', async () => {
        const t = convexTest(schema, modules)
        await t.run(async (ctx) => {
            await ctx.db.insert('controllers', {
                controllerId: NEW_ID,
                publicKey: 'key',
                name: 'Home',
                registeredAt: 1,
                ...RETIRED_CONTROLLER_FIELDS,
            })
            await ctx.db.insert('controllers', {
                controllerId: 'nemu_fedcba9876543210fedcba9876543210',
                publicKey: 'other-key',
                name: 'Cabin',
                registeredAt: 2,
            })
        })

        const cleared = await t.mutation(
            internal.migrations.clearLanTlsFields,
            {}
        )
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        expect(cleared).toBe(1)
        const rows = await t.run((ctx) => ctx.db.query('controllers').collect())
        expect(rows.map(({ _id, _creationTime, ...row }) => row)).toEqual([
            {
                controllerId: NEW_ID,
                publicKey: 'key',
                name: 'Home',
                registeredAt: 1,
            },
            {
                controllerId: 'nemu_fedcba9876543210fedcba9876543210',
                publicKey: 'other-key',
                name: 'Cabin',
                registeredAt: 2,
            },
        ])
    })

    test('clears Controllers past the first batch, and a rerun clears none', async () => {
        const t = convexTest(schema, modules)
        await t.run(async (ctx) => {
            for (let i = 0; i < 150; i++) {
                await ctx.db.insert('controllers', {
                    controllerId: `nemu_${i.toString(16).padStart(32, '0')}`,
                    publicKey: 'key',
                    name: 'Home',
                    registeredAt: i,
                    lanIp: '192.168.1.20',
                })
            }
        })

        await t.mutation(internal.migrations.clearLanTlsFields, {})
        await t.finishAllScheduledFunctions(vi.runAllTimers)

        const left = await t.run(async (ctx) =>
            (await ctx.db.query('controllers').collect()).filter(
                (row) => row.lanIp !== undefined
            )
        )
        expect(left).toHaveLength(0)
        expect(
            await t.mutation(internal.migrations.clearLanTlsFields, {})
        ).toBe(0)
    })
})
