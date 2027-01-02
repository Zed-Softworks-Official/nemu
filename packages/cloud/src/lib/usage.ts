import { type Infer, v } from 'convex/values'
import { literals } from 'convex-helpers/validators'
import type { MutationCtx } from '../functions/_generated/server'
import { homeEntitlement } from './plans'
import { controllerFor } from './projections'

export const RELAY_SAMPLE_ONE_IN = 20

export const USAGE_RETENTION_MONTHS = 13

export const MAX_REPORTED_READS = 10_000

export const COVERAGES = ['free', 'trial', 'paid'] as const

export type Coverage = (typeof COVERAGES)[number]

export const coverageValidator = literals(...COVERAGES)

export const USAGE_COUNTERS = {
    relayRequests: v.number(),
    relayRequestBytes: v.number(),
    relayResponses: v.number(),
    relayResponseBytes: v.number(),
    relayPushes: v.number(),
    relayPushBytes: v.number(),
    relayReads: v.number(),
    relayAcknowledgements: v.number(),
    relayAcknowledgementsWithoutReads: v.number(),
    backupUploads: v.number(),
    backupUploadBytes: v.number(),
    backupDownloadsOffered: v.number(),
    backupDownloads: v.number(),
    backupDownloadBytes: v.number(),
    backupByteDays: v.number(),
    homeDays: v.number(),
} as const

const countersValidator = v.object(USAGE_COUNTERS)

export type UsageCounters = Infer<typeof countersValidator>

const COUNTER_NAMES = Object.keys(USAGE_COUNTERS) as Array<keyof UsageCounters>

export function addUsage(
    current: UsageCounters | null,
    added: Partial<UsageCounters>
): UsageCounters {
    return Object.fromEntries(
        COUNTER_NAMES.map((name) => [
            name,
            (current?.[name] ?? 0) + (added[name] ?? 0),
        ])
    ) as UsageCounters
}

export function monthOf(at: number): string {
    return new Date(at).toISOString().slice(0, 7)
}

export function dayOf(at: number): number {
    return new Date(at).getUTCDate()
}

export function daysIn(month: string): number {
    const start = new Date(`${month}-01T00:00:00Z`)
    return new Date(
        Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)
    ).getUTCDate()
}

export function oldestKeptMonth(at: number): string {
    const now = new Date(at)
    return monthOf(
        Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth() - USAGE_RETENTION_MONTHS,
            1
        )
    )
}

export async function countUsage(
    ctx: MutationCtx,
    controllerId: string,
    added: Partial<UsageCounters>,
    at = Date.now()
) {
    if (!(await controllerFor(ctx, controllerId))) return
    const { source } = await homeEntitlement(ctx, controllerId)
    const coverage: Coverage =
        source === null ? 'free' : source === 'plan' ? 'paid' : 'trial'
    const month = monthOf(at)
    const row = await ctx.db
        .query('homeUsage')
        .withIndex('by_controller_and_month', (q) =>
            q
                .eq('controllerId', controllerId)
                .eq('month', month)
                .eq('coverage', coverage)
        )
        .unique()
    if (row) await ctx.db.patch(row._id, addUsage(row, added))
    else {
        await ctx.db.insert('homeUsage', {
            controllerId,
            month,
            coverage,
            ...addUsage(null, added),
        })
    }
}

export async function sampleUsage(
    ctx: MutationCtx,
    controllerId: string,
    added: Partial<UsageCounters>
) {
    if (Math.random() * RELAY_SAMPLE_ONE_IN >= 1) return
    await countUsage(
        ctx,
        controllerId,
        Object.fromEntries(
            Object.entries(added).map(([name, count]) => [
                name,
                count * RELAY_SAMPLE_ONE_IN,
            ])
        )
    )
}

export function envelopeBytes(sealed: {
    enc?: string
    ciphertext: string
    signature: string
}): number {
    return (
        (sealed.enc?.length ?? 0) +
        sealed.ciphertext.length +
        sealed.signature.length
    )
}
