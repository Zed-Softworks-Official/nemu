import { type Infer, v } from 'convex/values'
import type { Doc } from '../functions/_generated/dataModel'
import {
    addUsage,
    type Coverage,
    coverageValidator,
    dayOf,
    daysIn,
    monthOf,
    RELAY_SAMPLE_ONE_IN,
    USAGE_COUNTERS,
    type UsageCounters,
} from './usage'
import type { RateTable, UsageOperation } from './usageRates'

const nullableNumber = v.union(v.number(), v.null())

const costValidator = v.object({
    relay: v.number(),
    backups: v.number(),
    total: v.number(),
})

type Cost = Infer<typeof costValidator>

const classValidator = v.object({
    homes: v.number(),
    usd: v.object({
        total: v.number(),
        average: nullableNumber,
        median: nullableNumber,
        p90: nullableNumber,
    }),
    usage: v.object(USAGE_COUNTERS),
})

const gapValidator = v.union(
    v.object({ gap: v.literal('unfinished_month') }),
    v.object({
        gap: v.literal('days_not_measured'),
        days: v.array(v.number()),
    }),
    v.object({
        gap: v.literal('reads_not_reported'),
        homes: v.number(),
        shareOfAcknowledgements: v.number(),
    }),
    v.object({ gap: v.literal('payments_not_given') })
)

export const usageReportValidator = v.object({
    month: v.string(),
    rates: v.string(),
    relaySampledOneIn: v.number(),
    gaps: v.array(gapValidator),
    classes: v.object({
        free: classValidator,
        trial: classValidator,
        paid: classValidator,
    }),
    perPayingHomeUsd: v.object({
        usage: nullableNumber,
        fixed: nullableNumber,
        paymentFees: nullableNumber,
        total: nullableNumber,
    }),
    fixed: v.array(v.object({ name: v.string(), usd: v.number() })),
    homes: v.array(
        v.object({
            controllerId: v.string(),
            coverage: coverageValidator,
            days: v.number(),
            usd: costValidator,
            readsNotReported: v.boolean(),
        })
    ),
})

type UsageReport = Infer<typeof usageReportValidator>

const round = (usd: number) => Math.round(usd * 1e8) / 1e8

function operationsUsd(
    usage: UsageCounters,
    operations: readonly UsageOperation[],
    { usdPer, perOperation }: RateTable
): number {
    return operations.reduce((total, operation) => {
        const { functionCalls, databaseIoBytes } = perOperation[operation]
        return (
            total +
            usage[operation] *
                (functionCalls * usdPer.functionCall +
                    databaseIoBytes * usdPer.databaseIoByte)
        )
    }, 0)
}

export function usageUsd(
    usage: UsageCounters,
    month: string,
    rates: RateTable
): Cost {
    const { usdPer, databaseIoPerRelayByte } = rates
    const relay =
        operationsUsd(
            usage,
            [
                'relayRequests',
                'relayResponses',
                'relayPushes',
                'relayReads',
                'relayAcknowledgements',
            ],
            rates
        ) +
        (usage.relayRequestBytes +
            usage.relayResponseBytes +
            usage.relayPushBytes) *
            (databaseIoPerRelayByte * usdPer.databaseIoByte + usdPer.egressByte)
    const backups =
        operationsUsd(
            usage,
            ['backupUploads', 'backupDownloadsOffered', 'backupDownloads'],
            rates
        ) +
        usage.backupDownloadBytes * usdPer.egressByte +
        (usage.backupByteDays / daysIn(month)) * usdPer.fileStorageByteMonth
    return { relay, backups, total: relay + backups }
}

function percentile(sorted: number[], share: number): number | null {
    const value = sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)]
    return value === undefined ? null : round(value)
}

function median(sorted: number[]): number | null {
    const upper = sorted[Math.floor(sorted.length / 2)]
    const lower = sorted[Math.ceil(sorted.length / 2) - 1]
    return upper === undefined || lower === undefined
        ? null
        : round((lower + upper) / 2)
}

function classReport(homes: Array<{ row: UsageCounters; usd: Cost }>) {
    const costs = homes.map(({ usd }) => usd.total).sort((a, b) => a - b)
    const total = costs.reduce((sum, usd) => sum + usd, 0)
    return {
        homes: homes.length,
        usd: {
            total: round(total),
            average: homes.length === 0 ? null : round(total / homes.length),
            median: median(costs),
            p90: percentile(costs, 0.9),
        },
        usage: homes.reduce(
            (sum, { row }) => addUsage(sum, row),
            addUsage(null, {})
        ),
    }
}

function findGaps(input: {
    month: string
    now: number
    rows: UsageCounters[]
    daysMeasured: number[]
    hasPayments: boolean
}): UsageReport['gaps'] {
    const gaps: UsageReport['gaps'] = []
    const current = monthOf(input.now)
    if (input.month >= current) gaps.push({ gap: 'unfinished_month' })
    const lastDay =
        input.month > current
            ? 0
            : input.month === current
              ? dayOf(input.now)
              : daysIn(input.month)
    const days = Array.from({ length: lastDay }, (_, day) => day + 1).filter(
        (day) => !input.daysMeasured.includes(day)
    )
    if (days.length > 0) gaps.push({ gap: 'days_not_measured', days })
    const { relayAcknowledgements, relayAcknowledgementsWithoutReads } =
        input.rows.reduce((sum, row) => addUsage(sum, row), addUsage(null, {}))
    if (relayAcknowledgementsWithoutReads > 0) {
        gaps.push({
            gap: 'reads_not_reported',
            homes: input.rows.filter(
                (row) => row.relayAcknowledgementsWithoutReads > 0
            ).length,
            shareOfAcknowledgements:
                relayAcknowledgementsWithoutReads / relayAcknowledgements,
        })
    }
    if (!input.hasPayments) gaps.push({ gap: 'payments_not_given' })
    return gaps
}

export function usageReport(input: {
    month: string
    now: number
    rows: Array<Doc<'homeUsage'>>
    daysMeasured: number[]
    rates: RateTable
    payments: { count: number; grossUsd: number } | null
}): UsageReport {
    const { month, rates, payments } = input
    const homes = input.rows.map((row) => ({
        row,
        usd: usageUsd(row, month, rates),
    }))
    const ofClass = (coverage: Coverage) =>
        classReport(homes.filter(({ row }) => row.coverage === coverage))
    const paid = ofClass('paid')
    const perPayingHome = (usd: number) =>
        paid.homes === 0 ? null : usd / paid.homes
    const usage = perPayingHome(
        homes
            .filter(({ row }) => row.coverage === 'paid')
            .reduce((sum, { usd }) => sum + usd.total, 0)
    )
    const fixed = perPayingHome(
        rates.monthlyFixed.reduce((sum, { usd }) => sum + usd, 0)
    )
    const paymentFees =
        payments &&
        perPayingHome(
            payments.grossUsd * rates.payment.share +
                payments.count * rates.payment.usdEach
        )
    const rounded = (usd: number | null) => (usd === null ? null : round(usd))
    return {
        month,
        rates: rates.version,
        relaySampledOneIn: RELAY_SAMPLE_ONE_IN,
        gaps: findGaps({
            month,
            now: input.now,
            rows: input.rows,
            daysMeasured: input.daysMeasured,
            hasPayments: payments !== null,
        }),
        classes: { free: ofClass('free'), trial: ofClass('trial'), paid },
        perPayingHomeUsd: {
            usage: rounded(usage),
            fixed: rounded(fixed),
            paymentFees: rounded(paymentFees),
            total:
                usage === null || fixed === null || paymentFees === null
                    ? null
                    : round(usage + fixed + paymentFees),
        },
        fixed: rates.monthlyFixed,
        homes: homes
            .sort((a, b) => b.usd.total - a.usd.total)
            .map(({ row, usd }) => ({
                controllerId: row.controllerId,
                coverage: row.coverage,
                days: row.homeDays,
                usd: {
                    relay: round(usd.relay),
                    backups: round(usd.backups),
                    total: round(usd.total),
                },
                readsNotReported: row.relayAcknowledgementsWithoutReads > 0,
            })),
    }
}
