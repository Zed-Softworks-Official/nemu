import { v } from 'convex/values'
import { backupBytes } from '../lib/cloudBackups'
import { countUsage, dayOf, monthOf, oldestKeptMonth } from '../lib/usage'
import { RATE_TABLES } from '../lib/usageRates'
import { usageReport, usageReportValidator } from '../lib/usageReport'
import { internal } from './_generated/api'
import {
    internalMutation,
    internalQuery,
    type QueryCtx,
} from './_generated/server'

const HOMES_PER_BATCH = 50
const PRUNE_BATCH = 500

async function measuredMonth(ctx: QueryCtx, month: string) {
    return await ctx.db
        .query('usageMonths')
        .withIndex('by_month', (q) => q.eq('month', month))
        .unique()
}

export const measureDay = internalMutation({
    args: {
        rest: v.optional(v.object({ at: v.number(), cursor: v.string() })),
    },
    returns: v.null(),
    handler: async (ctx, { rest }) => {
        const at = rest?.at ?? Date.now()
        if (!rest) {
            const month = monthOf(at)
            const day = dayOf(at)
            const row = await measuredMonth(ctx, month)
            if (row?.daysMeasured.includes(day)) return null
            if (row) {
                await ctx.db.patch(row._id, {
                    daysMeasured: [...row.daysMeasured, day],
                })
            } else {
                await ctx.db.insert('usageMonths', {
                    month,
                    daysMeasured: [day],
                })
            }
            await ctx.scheduler.runAfter(0, internal.usage.prune, {})
        }
        const page = await ctx.db.query('controllers').paginate({
            cursor: rest?.cursor ?? null,
            numItems: HOMES_PER_BATCH,
        })
        for (const { controllerId } of page.page) {
            await countUsage(
                ctx,
                controllerId,
                {
                    homeDays: 1,
                    backupByteDays: await backupBytes(ctx, controllerId),
                },
                at
            )
        }
        if (!page.isDone) {
            await ctx.scheduler.runAfter(0, internal.usage.measureDay, {
                rest: { at, cursor: page.continueCursor },
            })
        }
        return null
    },
})

export const prune = internalMutation({
    args: {},
    returns: v.null(),
    handler: async (ctx) => {
        const oldest = oldestKeptMonth(Date.now())
        let deleted = 0
        for (const table of ['homeUsage', 'usageMonths'] as const) {
            const rows = await ctx.db
                .query(table)
                .withIndex('by_month', (q) => q.lt('month', oldest))
                .take(PRUNE_BATCH)
            for (const row of rows) await ctx.db.delete(row._id)
            deleted = Math.max(deleted, rows.length)
        }
        if (deleted === PRUNE_BATCH) {
            await ctx.scheduler.runAfter(0, internal.usage.prune, {})
        }
        return null
    },
})

export const report = internalQuery({
    args: {
        month: v.string(),
        rates: v.optional(v.string()),
        payments: v.optional(
            v.object({ count: v.number(), grossUsd: v.number() })
        ),
    },
    returns: usageReportValidator,
    handler: async (ctx, { month, rates, payments }) => {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
            throw new Error('month must look like 2027-01')
        }
        const table = rates
            ? RATE_TABLES.find(({ version }) => version === rates)
            : RATE_TABLES[0]
        if (!table) throw new Error(`No rate table ${rates}`)
        const rows = await ctx.db
            .query('homeUsage')
            .withIndex('by_month', (q) => q.eq('month', month))
            .collect()
        return usageReport({
            month,
            now: Date.now(),
            rows,
            daysMeasured: (await measuredMonth(ctx, month))?.daysMeasured ?? [],
            rates: table,
            payments: payments ?? null,
        })
    },
})
