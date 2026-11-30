import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { TableNames } from './_generated/dataModel'
import { internalMutation } from './_generated/server'

// One-off data migrations for the NEM-140 trust model. Each runs in
// batches and reschedules itself until it is done, so run it once per
// deployment, after deploying:
//
//     npx convex run migrations:retireLegacyTlsKeys
//     npx convex run migrations:deleteRetiredTables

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
 * Tables the schema no longer has (NEM-135): `pairings`, which held roles
 * and Home claims, and `invites`, which held unsigned Invitations. Convex
 * keeps a dropped table's rows until they are deleted.
 */
const RETIRED_TABLES = ['pairings', 'invites'] as const

/**
 * NEM-135: deletes what is left in the retired tables. Returns how many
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
