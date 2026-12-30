import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { TableNames } from './_generated/dataModel'
import { internalMutation } from './_generated/server'

const BATCH = 100

const RETIRED_TABLES = ['pairings', 'invites', 'acmeAccounts'] as const

export const deleteRetiredTables = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        for (const table of RETIRED_TABLES) {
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
