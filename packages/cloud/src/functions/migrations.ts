import { isControllerId } from '@nemu/protocol/relay-crypto'
import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { TableNames } from './_generated/dataModel'
import { internalMutation } from './_generated/server'

// One-off data migrations. Each runs in batches and reschedules itself
// until it is done, so run it once per deployment, after deploying:
//
//     npx convex run migrations:retireLegacyTlsKeys
//     npx convex run migrations:deleteRetiredTables
//     npx convex run migrations:deleteOldFormatControllerIds
//     npx convex run migrations:clearLanTlsFields

const BATCH = 100

/**
 * NEM-122: deletes every LAN TLS key Convex made, and keeps each
 * certificate for revocation. Until the Controller sends a CSR it keeps
 * serving the certificate it already installed. Returns how many keys this
 * batch deleted.
 */
export const retireLegacyTlsKeys = internalMutation({
    args: { cursor: v.optional(v.string()) },
    returns: v.number(),
    handler: async (ctx, args) => {
        const page = await ctx.db
            .query('controllers')
            .paginate({ cursor: args.cursor ?? null, numItems: BATCH })
        let retired = 0
        for (const controller of page.page) {
            if (controller.tlsKeyPem === undefined) continue
            await ctx.db.patch(controller._id, {
                tlsKeyPem: undefined,
                tlsCertPem: undefined,
                tlsExpiresAt: undefined,
                legacyTlsCertPem:
                    controller.legacyTlsCertPem ?? controller.tlsCertPem,
            })
            retired += 1
        }
        if (!page.isDone) {
            await ctx.scheduler.runAfter(
                0,
                internal.migrations.retireLegacyTlsKeys,
                { cursor: page.continueCursor }
            )
        }
        return retired
    },
})

/**
 * Tables the schema no longer has: `pairings`, which held roles and Home
 * claims, and `invites`, which held unsigned Invitations (NEM-135), and
 * `acmeAccounts`, which held the ACME account key (NEM-338). Convex keeps a
 * dropped table's rows until they are deleted.
 */
const RETIRED_TABLES = ['pairings', 'invites', 'acmeAccounts'] as const

/**
 * Deletes what is left in the retired tables. Returns how many
 * rows this batch deleted.
 */
export const deleteRetiredTables = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        for (const table of RETIRED_TABLES) {
            // Not in the schema any more, so not in its table names.
            const rows = await ctx.db
                .query(table as unknown as TableNames)
                .take(BATCH)
            if (rows.length === 0) continue
            for (const row of rows) {
                await ctx.db.delete(row._id)
            }
            await ctx.scheduler.runAfter(
                0,
                internal.migrations.deleteRetiredTables,
                {}
            )
            return rows.length
        }
        return 0
    },
})

/** Every table keyed by a Controller ID. */
const CONTROLLER_TABLES = [
    'controllers',
    'spentControllerChallenges',
    'membershipRoutes',
    'invitations',
    'relayMessages',
] as const

/**
 * NEM-215: Controller IDs are now derived from identity keys (ADR-0041),
 * and Core re-derives its ID on boot. Deletes every row keyed by an old
 * random ID, table by table. Returns how many rows this batch deleted.
 */
export const deleteOldFormatControllerIds = internalMutation({
    args: {
        tableIndex: v.optional(v.number()),
        cursor: v.optional(v.string()),
    },
    returns: v.number(),
    handler: async (ctx, args) => {
        const tableIndex = args.tableIndex ?? 0
        const table = CONTROLLER_TABLES[tableIndex]
        if (table === undefined) return 0
        const page = await ctx.db
            .query(table)
            .paginate({ cursor: args.cursor ?? null, numItems: BATCH })
        let deleted = 0
        for (const row of page.page) {
            if (isControllerId(row.controllerId)) continue
            await ctx.db.delete(row._id)
            deleted += 1
        }
        await ctx.scheduler.runAfter(
            0,
            internal.migrations.deleteOldFormatControllerIds,
            page.isDone
                ? { tableIndex: tableIndex + 1 }
                : { tableIndex, cursor: page.continueCursor }
        )
        return deleted
    },
})

/** The `controllers` fields that LAN TLS needed (ADR-0044). */
export const RETIRED_CONTROLLER_FIELDS = [
    'lanIp',
    'lanHostname',
    'tlsCertPem',
    'tlsExpiresAt',
    'tlsCsrPem',
    'tlsOrderStartedAt',
    'legacyTlsCertPem',
    'tlsKeyPem',
] as const

/**
 * NEM-338: Controllers are reached over Local links (ADR-0044), so Convex
 * keeps no LAN address, hostname, certificate, CSR or key for them. The
 * schema keeps these fields optional until this has run in every
 * deployment. Returns how many Controllers this batch cleared.
 */
export const clearLanTlsFields = internalMutation({
    args: { cursor: v.optional(v.string()) },
    returns: v.number(),
    handler: async (ctx, args) => {
        const page = await ctx.db
            .query('controllers')
            .paginate({ cursor: args.cursor ?? null, numItems: BATCH })
        let cleared = 0
        for (const controller of page.page) {
            const held = RETIRED_CONTROLLER_FIELDS.filter(
                (field) => controller[field] !== undefined
            )
            if (held.length === 0) continue
            await ctx.db.patch(
                controller._id,
                Object.fromEntries(held.map((field) => [field, undefined]))
            )
            cleared += 1
        }
        if (!page.isDone) {
            await ctx.scheduler.runAfter(
                0,
                internal.migrations.clearLanTlsFields,
                { cursor: page.continueCursor }
            )
        }
        return cleared
    },
})
