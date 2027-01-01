'use client'

import { STALE_VALUES, useController } from '@nemu/controller'
import {
    formatDuration,
    formatValue,
    levelLabel,
    serviceLabel,
} from '@nemu/controller/system'
import type {
    HealthTrend,
    HealthTrendSample,
    ServiceReport,
} from '@nemu/protocol'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import {
    type ChartConfig,
    ChartContainer,
    ChartTooltip,
    ChartTooltipContent,
} from '@nemu/ui/components/chart'
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import { ServerIcon, TriangleAlertIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import { TryAgain } from '~/components/states'
import {
    appendHealthTrend,
    HEALTH_TREND_WINDOW_MS,
    healthTrendCursor,
    serviceTimelines,
    type TimelineSegment,
    type TimelineStatus,
} from '~/lib/system-presentation'

export const HEALTH_TREND_POLL_MS = 60_000

type SeriesKey = Exclude<keyof HealthTrendSample, 'at'>

const SERIES: {
    key: SeriesKey
    title: string
    unit: 'percent' | 'celsius' | 'bytes'
    color: string
}[] = [
    {
        key: 'cpuPercent',
        title: 'CPU',
        unit: 'percent',
        color: 'var(--chart-1)',
    },
    {
        key: 'cpuTemperatureCelsius',
        title: 'CPU temperature',
        unit: 'celsius',
        color: 'var(--chart-2)',
    },
    {
        key: 'memoryUsedBytes',
        title: 'Memory',
        unit: 'bytes',
        color: 'var(--chart-3)',
    },
    {
        key: 'diskUsedBytes',
        title: 'Disk',
        unit: 'bytes',
        color: 'var(--chart-4)',
    },
]

const timelineLabel: Record<TimelineStatus, string> = {
    up: 'Up',
    degraded: 'Degraded',
    down: 'Down',
    unknown: 'No record',
}

const timelineColor: Record<TimelineStatus, string> = {
    up: 'bg-primary/70',
    degraded: 'bg-warning',
    down: 'bg-destructive',
    unknown: 'bg-muted',
}

export function SystemHealthTrend({
    services,
    stale,
    now,
}: {
    services: ServiceReport[]
    stale: boolean
    now: number
}) {
    const { read, retry } = useHealthTrend()
    return (
        <Card
            aria-label="Health trend"
            className={cn(stale && 'grayscale')}
            role="region"
        >
            <CardHeader>
                <CardTitle>Health trend</CardTitle>
                <CardDescription>
                    The last 24 hours at one-minute resolution. New minutes
                    appear while this page is open.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
                {read.kind === 'loading' ? (
                    <Skeleton className="h-64" />
                ) : read.kind === 'failed' ? (
                    <Notice
                        action={<TryAgain onClick={retry} />}
                        description="Nemu also tries by itself every minute."
                        icon={TriangleAlertIcon}
                        title="Couldn’t load the Health trend"
                        tone="destructive"
                    />
                ) : (
                    <>
                        {read.behind && !stale ? (
                            <Notice
                                action={<TryAgain onClick={retry} />}
                                description={`${STALE_VALUES} Nemu also tries by itself every minute.`}
                                title="Couldn’t refresh the Health trend"
                                tone="destructive"
                            />
                        ) : null}
                        {read.trend.samples.length === 0 ? (
                            <Empty className="p-6">
                                <EmptyHeader>
                                    <EmptyMedia variant="icon">
                                        <ServerIcon />
                                    </EmptyMedia>
                                    <EmptyTitle>No Health trend yet</EmptyTitle>
                                    <EmptyDescription>
                                        The Controller records a sample every
                                        minute. The trend starts empty after a
                                        restore.
                                    </EmptyDescription>
                                </EmptyHeader>
                            </Empty>
                        ) : (
                            <div className="grid gap-6 md:grid-cols-2">
                                {SERIES.map((series) => (
                                    <TrendChart
                                        key={series.key}
                                        samples={read.trend.samples}
                                        series={series}
                                        stale={stale || read.behind}
                                    />
                                ))}
                            </div>
                        )}
                        <ServiceTimelineList
                            now={now}
                            services={services}
                            trend={read.trend}
                        />
                    </>
                )}
            </CardContent>
        </Card>
    )
}

type TrendRead =
    | { kind: 'loading' }
    | { kind: 'failed' }
    | { kind: 'loaded'; trend: HealthTrend; behind: boolean }

function useHealthTrend(): { read: TrendRead; retry: () => void } {
    const { status, getHealthTrend } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const [read, setRead] = useState<TrendRead>({ kind: 'loading' })
    const [attempt, setAttempt] = useState(0)
    const latest = useRef<HealthTrend | null>(null)

    useEffect(() => {
        if (!connected) return
        let cancelled = false
        const fetchNewer = () => {
            const current = latest.current
            const since = current ? healthTrendCursor(current) : undefined
            getHealthTrend(since).then(
                (newer) => {
                    if (cancelled) return
                    const next = appendHealthTrend(
                        latest.current ?? { samples: [], events: [] },
                        newer,
                        Date.now()
                    )
                    latest.current = next
                    setRead({ kind: 'loaded', trend: next, behind: false })
                },
                () => {
                    if (cancelled) return
                    setRead((was) =>
                        was.kind === 'loaded'
                            ? { ...was, behind: true }
                            : { kind: 'failed' }
                    )
                }
            )
        }
        fetchNewer()
        const timer = setInterval(fetchNewer, HEALTH_TREND_POLL_MS)
        return () => {
            cancelled = true
            clearInterval(timer)
        }
    }, [attempt, connected, getHealthTrend])

    return { read, retry: () => setAttempt((value) => value + 1) }
}

function TrendChart({
    samples,
    series,
    stale,
}: {
    samples: HealthTrendSample[]
    series: (typeof SERIES)[number]
    stale: boolean
}) {
    const rows = samples.map((sample) => ({
        at: Date.parse(sample.at),
        [series.key]: sample[series.key],
    }))
    const newest = samples.at(-1)?.[series.key] ?? null
    const config = {
        [series.key]: { label: series.title, color: series.color },
    } satisfies ChartConfig
    return (
        <figure aria-label={`${series.title} trend`} className="min-w-0">
            <figcaption className="mb-2 flex items-baseline justify-between gap-2">
                <span className="font-medium text-sm">{series.title}</span>
                <span className="text-muted-foreground text-xs tabular-nums">
                    {stale ? 'Last known' : 'Latest'}{' '}
                    {newest === null
                        ? levelLabel.unavailable
                        : formatValue(newest, series.unit)}
                </span>
            </figcaption>
            <ChartContainer
                className="aspect-auto h-48 w-full min-w-0"
                config={config}
            >
                <LineChart
                    accessibilityLayer
                    data={rows}
                    margin={{ left: 0, right: 8, top: 8 }}
                >
                    <CartesianGrid vertical={false} />
                    <XAxis
                        axisLine={false}
                        dataKey="at"
                        domain={['dataMin', 'dataMax']}
                        minTickGap={32}
                        scale="time"
                        tickFormatter={formatClock}
                        tickLine={false}
                        tickMargin={10}
                        type="number"
                    />
                    <YAxis
                        axisLine={false}
                        domain={
                            series.unit === 'percent'
                                ? [0, 100]
                                : ['auto', 'auto']
                        }
                        tickFormatter={(value: number) =>
                            formatValue(value, series.unit)
                        }
                        tickLine={false}
                        width={64}
                    />
                    <ChartTooltip
                        content={
                            <ChartTooltipContent
                                formatter={(value) =>
                                    typeof value === 'number'
                                        ? formatValue(value, series.unit)
                                        : levelLabel.unavailable
                                }
                                indicator="line"
                                labelFormatter={(_, payload) =>
                                    formatClock(payload[0]?.payload?.at)
                                }
                            />
                        }
                        cursor={false}
                    />
                    <Line
                        connectNulls={false}
                        dataKey={series.key}
                        dot={false}
                        stroke={`var(--color-${series.key})`}
                        strokeWidth={2}
                        type="monotone"
                    />
                </LineChart>
            </ChartContainer>
        </figure>
    )
}

function ServiceTimelineList({
    trend,
    services,
    now,
}: {
    trend: HealthTrend
    services: ServiceReport[]
    now: number
}) {
    const timelines = serviceTimelines(trend.events, services, now)
    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-baseline justify-between gap-2">
                <p className="font-medium text-sm">Service status</p>
                <p className="text-muted-foreground text-xs">
                    {formatClock(now - HEALTH_TREND_WINDOW_MS)} to now
                </p>
            </div>
            <ul aria-label="Service timeline" className="flex flex-col gap-2">
                {timelines.map(({ service, segments }) => {
                    const label = serviceLabel(service)
                    return (
                        <li
                            className="grid grid-cols-[8rem_1fr] items-center gap-3"
                            key={service}
                        >
                            <span className="truncate text-sm">{label}</span>
                            <ol
                                aria-label={`${label} timeline`}
                                className="flex h-4 overflow-hidden rounded-sm"
                            >
                                {segments.map((segment) => (
                                    <TimelineBar
                                        key={segment.start}
                                        segment={segment}
                                    />
                                ))}
                            </ol>
                        </li>
                    )
                })}
            </ul>
            <div
                aria-hidden
                className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-xs"
            >
                {(['up', 'degraded', 'down', 'unknown'] as const).map(
                    (status) => (
                        <span
                            className="flex items-center gap-1.5"
                            key={status}
                        >
                            <span
                                className={cn(
                                    'size-2 rounded-full',
                                    timelineColor[status]
                                )}
                            />
                            {timelineLabel[status]}
                        </span>
                    )
                )}
            </div>
        </div>
    )
}

function TimelineBar({ segment }: { segment: TimelineSegment }) {
    const text = `${timelineLabel[segment.status]} for ${formatDuration(
        (segment.end - segment.start) / 1000
    )}`
    return (
        <li
            className={cn('h-full min-w-px', timelineColor[segment.status])}
            data-status={segment.status}
            style={{ flexGrow: segment.end - segment.start }}
            title={`${text}, from ${formatClock(segment.start)}`}
        >
            <span className="sr-only">{text}</span>
        </li>
    )
}

function formatClock(timestamp: unknown): string {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return ''
    return new Intl.DateTimeFormat('en', {
        hour: 'numeric',
        minute: '2-digit',
    }).format(timestamp)
}
