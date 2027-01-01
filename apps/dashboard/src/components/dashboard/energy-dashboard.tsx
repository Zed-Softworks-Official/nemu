'use client'

import { useUser } from '@clerk/nextjs'
import { useCapabilityState, useController, useDevices } from '@nemu/controller'
import {
    collectHistory,
    liveDesignatedPower,
    loadTodayEnergy,
} from '@nemu/controller/energy'
import type {
    CapabilityCurrentState,
    HistoryQuery,
    HistoryQueryRead,
    HomeMeterDesignation,
} from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardAction,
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
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@nemu/ui/components/select'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    ArrowUpRightIcon,
    GaugeIcon,
    LoaderCircleIcon,
    RefreshCwIcon,
    ServerOffIcon,
    TriangleAlertIcon,
    ZapIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts'
import { getCategoryLabel, presentDevice } from '~/lib/device-presentation'
import {
    buildMeterReadings,
    canDesignateHomeMeter,
    chartModesForDesignation,
    designationSelection,
    type EnergySummary,
    energyDirectionPlan,
    formatEnergy,
    formatPower,
    type HistoryRangeId,
    historyQueryWindow,
    historyRangeOptions,
    homeHistoryQuery,
    livePowerFlowLabel,
    type MeterReading,
    type MeterScope,
    type PresentedContributorBreakdown,
    type PresentedHistorySeries,
    presentContributorBreakdown,
    presentHistorySeries,
    selectableMeterScopes,
} from '~/lib/energy-presentation'
import { DeviceIcon } from './device-icon'
import { Page } from './page'
import { PageHeader } from './page-header'
import { StatStrip } from './stat-strip'

const powerChartConfig = {
    power: { label: 'Power (W)', color: 'var(--chart-2)' },
} satisfies ChartConfig

const energyChartConfig = {
    imported: { label: 'Imported (kWh)', color: 'var(--chart-2)' },
    exported: { label: 'Exported (kWh)', color: 'var(--chart-4)' },
} satisfies ChartConfig

type HouseholdRole = 'owner' | 'member' | 'unknown'

export function EnergyDashboard() {
    const { devices, error, refresh, status } = useDevices()
    const { view } = useCapabilityState()
    const {
        reprobe,
        queryHistory,
        getHomeMeterDesignation,
        designateHomeMeter,
        getMembers,
    } = useController()
    const { user, isLoaded: userLoaded } = useUser()
    const userId = user?.id
    const userEmail = user?.primaryEmailAddress?.emailAddress
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const presentedDevices = useMemo(
        () =>
            devices?.map((device) =>
                presentDevice(device, view?.capabilities)
            ) ?? [],
        [devices, view]
    )
    const meterReadings = useMemo(
        () => buildMeterReadings(presentedDevices),
        [presentedDevices]
    )
    const [designation, setDesignation] = useState<
        HomeMeterDesignation | null | undefined
    >(undefined)
    const [designationError, setDesignationError] = useState<string | null>(
        null
    )
    const [role, setRole] = useState<HouseholdRole | undefined>(undefined)
    const [roleError, setRoleError] = useState<string | null>(null)
    const [roleAttempt, setRoleAttempt] = useState(0)
    const [designationAttempt, setDesignationAttempt] = useState(0)

    useEffect(() => {
        if (!connected) {
            setDesignation(undefined)
            return
        }
        let cancelled = false
        setDesignation(undefined)
        setDesignationError(null)
        void getHomeMeterDesignation()
            .then((next) => {
                if (!cancelled) setDesignation(next)
            })
            .catch((err: unknown) => {
                if (cancelled) return
                setDesignationError(
                    err instanceof Error
                        ? err.message
                        : 'Your Controller didn’t return it.'
                )
            })
        return () => {
            cancelled = true
        }
    }, [connected, designationAttempt, getHomeMeterDesignation])

    useEffect(() => {
        if (!connected || !userLoaded) {
            setRole(undefined)
            return
        }
        let cancelled = false
        setRole(undefined)
        setRoleError(null)
        void getMembers()
            .then((members) => {
                if (cancelled) return
                const email = userEmail?.toLowerCase()
                const me = members.find(
                    (member) =>
                        member.userId === userId ||
                        member.email.toLowerCase() === email
                )
                setRole(me?.role ?? 'unknown')
            })
            .catch((err: unknown) => {
                if (cancelled) return
                setRole('unknown')
                setRoleError(
                    err instanceof Error
                        ? err.message
                        : 'Your Controller didn’t return it.'
                )
            })
        return () => {
            cancelled = true
        }
    }, [connected, getMembers, roleAttempt, userEmail, userId, userLoaded])

    if (!devices && error && status.mode !== 'offline') {
        return (
            <EnergyPageFrame>
                <EnergyState
                    description="Your Controller didn’t return its Devices."
                    icon={TriangleAlertIcon}
                    onAction={() => void refresh()}
                    title="Couldn’t load energy"
                />
            </EnergyPageFrame>
        )
    }

    if (!devices && status.mode === 'offline') {
        return (
            <EnergyPageFrame>
                <EnergyState
                    description="Nemu has no energy readings from this Controller yet."
                    icon={ServerOffIcon}
                    onAction={() => void reprobe()}
                    title="Can’t reach the Controller"
                />
            </EnergyPageFrame>
        )
    }

    if (
        !devices ||
        (status.mode !== 'offline' &&
            designation === undefined &&
            !designationError)
    ) {
        return <EnergySkeleton />
    }

    return (
        <EnergyPageFrame>
            {status.mode === 'offline' ? (
                <Notice
                    action={<TryAgain onClick={() => void reprobe()} />}
                    description="Live power and History load again once it can be reached."
                    icon={ServerOffIcon}
                    title="Can’t reach the Controller"
                    tone="warning"
                />
            ) : error ? (
                <Notice
                    action={<TryAgain onClick={() => void refresh()} />}
                    description="Some Device readings may be out of date."
                    title="Couldn’t refresh energy"
                    tone="destructive"
                />
            ) : null}
            {designationError && status.mode !== 'offline' ? (
                <Notice
                    action={
                        <TryAgain
                            onClick={() =>
                                setDesignationAttempt((attempt) => attempt + 1)
                            }
                        />
                    }
                    description={designationError}
                    title="Couldn’t load the Home meter"
                    tone="destructive"
                />
            ) : null}
            {designation ? (
                <HomeEnergy
                    capabilities={view?.capabilities}
                    designation={designation}
                    queryHistory={queryHistory}
                />
            ) : designationError || !connected ? null : (
                <NoHomeMeter
                    devices={presentedDevices}
                    onRetryRole={() => setRoleAttempt((attempt) => attempt + 1)}
                    onSaved={setDesignation}
                    readings={meterReadings}
                    role={role}
                    roleError={roleError}
                    saveDesignation={designateHomeMeter}
                />
            )}
        </EnergyPageFrame>
    )
}

function HomeEnergy({
    designation,
    capabilities,
    queryHistory,
}: {
    designation: HomeMeterDesignation
    capabilities: readonly CapabilityCurrentState[] | undefined
    queryHistory: (query: HistoryQuery) => Promise<HistoryQueryRead>
}) {
    const quantities = {
        powerCapabilityId: designation.powerCapabilityId,
        importedEnergyCapabilityId: designation.importedEnergyCapabilityId,
        exportedEnergyCapabilityId: designation.exportedEnergyCapabilityId,
    }
    const plan = energyDirectionPlan(quantities)
    const modes = chartModesForDesignation(quantities)
    const [range, setRange] = useState<HistoryRangeId>('24h')
    const [preferredMode, setPreferredMode] = useState<'power' | 'energy'>(
        'power'
    )
    const mode = modes.includes(preferredMode)
        ? preferredMode
        : (modes[0] ?? 'energy')
    const [today, setToday] = useState<{
        designationId: string
        imported: EnergySummary | null
        exported: EnergySummary | null
    } | null>(null)
    const [chart, setChart] = useState<{
        key: string
        series: PresentedHistorySeries[]
        contributors: PresentedContributorBreakdown[]
    } | null>(null)
    const [todayError, setTodayError] = useState<string | null>(null)
    const [chartError, setChartError] = useState<string | null>(null)
    const historyError = chartError ?? todayError
    const [attempt, setAttempt] = useState(0)
    const chartKey = `${designation.id}:${range}:${mode}`
    const visibleChart = chart?.key === chartKey ? chart.series : null
    const visibleContributors =
        chart?.key === chartKey ? chart.contributors : []
    const visibleToday = today?.designationId === designation.id ? today : null
    const live = liveDesignatedPower(
        capabilities,
        designation.powerCapabilityId
    )

    useEffect(() => {
        let cancelled = false
        setTodayError(null)
        void (async () => {
            try {
                const { imported, exported } = await loadTodayEnergy({
                    designation,
                    queryHistory,
                    now: new Date(),
                })
                if (cancelled) return
                setToday({ designationId: designation.id, imported, exported })
            } catch (err) {
                if (cancelled) return
                setTodayError(
                    err instanceof Error
                        ? err.message
                        : 'No figure is shown rather than a guess.'
                )
            }
        })()
        return () => {
            cancelled = true
        }
    }, [attempt, designation, queryHistory])

    useEffect(() => {
        if (modes.length === 0) return
        let cancelled = false
        setChartError(null)
        const queryWindow = historyQueryWindow(range, new Date())
        void (async () => {
            try {
                const loaded: PresentedHistorySeries[] = []
                const contributors: PresentedContributorBreakdown[] = []
                const loadMetric = async (
                    metric: 'power' | 'importedEnergy' | 'exportedEnergy'
                ) => {
                    const result = await collectHistory(
                        queryHistory,
                        homeHistoryQuery({
                            metric,
                            start: queryWindow.start,
                            end: queryWindow.end,
                            resolution: queryWindow.resolution,
                            breakdown: true,
                        })
                    )
                    loaded.push(
                        ...result.series.map((item) =>
                            presentHistorySeries({ ...item, metric })
                        )
                    )
                    const presented = presentContributorBreakdown(
                        result.breakdown,
                        metric
                    )
                    if (presented) contributors.push(presented)
                }
                if (mode === 'power' && quantities.powerCapabilityId) {
                    await loadMetric('power')
                }
                if (mode === 'energy') {
                    if (plan.imported !== 'absent') {
                        await loadMetric('importedEnergy')
                    }
                    if (plan.exported !== 'absent') {
                        await loadMetric('exportedEnergy')
                    }
                }
                if (!cancelled) {
                    setChart({ key: chartKey, series: loaded, contributors })
                }
            } catch (err) {
                if (cancelled) return
                setChartError(
                    err instanceof Error
                        ? err.message
                        : 'No figure is shown rather than a guess.'
                )
            }
        })()
        return () => {
            cancelled = true
        }
    }, [
        attempt,
        chartKey,
        mode,
        plan.exported,
        plan.imported,
        quantities.powerCapabilityId,
        queryHistory,
        range,
    ])

    const stats = [
        ...(quantities.powerCapabilityId
            ? [
                  {
                      label: 'Current Home power',
                      value: live ? formatPower(live.watts) : 'Unknown',
                      detail: live
                          ? livePowerFlowLabel(live.flow)
                          : 'Unavailable',
                  },
              ]
            : []),
        ...todayStat('Imported today', visibleToday?.imported),
        ...todayStat('Exported today', visibleToday?.exported),
    ]

    return (
        <>
            {stats.length > 0 ? <StatStrip stats={stats} /> : null}
            {historyError ? (
                <Notice
                    action={
                        <TryAgain
                            onClick={() => setAttempt((value) => value + 1)}
                        />
                    }
                    description={historyError}
                    title="Couldn’t load History"
                    tone="destructive"
                />
            ) : null}
            {modes.length === 0 ? null : (
                <Card className="min-w-0">
                    <CardHeader className="max-sm:flex max-sm:flex-col">
                        <CardTitle>
                            {mode === 'power' ? 'Power' : 'Energy'}
                        </CardTitle>
                        <CardDescription>
                            {mode === 'power'
                                ? 'Home power from the designated meter.'
                                : 'Imported and exported energy stay separate.'}
                        </CardDescription>
                        <CardAction className="flex flex-wrap items-center gap-2 max-sm:mt-2">
                            {modes.length > 1
                                ? modes.map((item) => (
                                      <Button
                                          aria-pressed={item === mode}
                                          key={item}
                                          onClick={() => setPreferredMode(item)}
                                          size="sm"
                                          variant={
                                              item === mode
                                                  ? 'secondary'
                                                  : 'ghost'
                                          }
                                      >
                                          {item === 'power'
                                              ? 'Power'
                                              : 'Energy'}
                                      </Button>
                                  ))
                                : null}
                            {historyRangeOptions().map((item) => (
                                <Button
                                    aria-pressed={item.id === range}
                                    key={item.id}
                                    onClick={() => setRange(item.id)}
                                    size="sm"
                                    variant={
                                        item.id === range
                                            ? 'secondary'
                                            : 'ghost'
                                    }
                                >
                                    {item.label}
                                </Button>
                            ))}
                        </CardAction>
                    </CardHeader>
                    <CardContent className="space-y-6">
                        {visibleChart === null ? (
                            chartError ? (
                                <ChartEmpty
                                    description="No figure is shown rather than a guess."
                                    title="No History to show"
                                />
                            ) : (
                                <Skeleton className="h-64" />
                            )
                        ) : (
                            <>
                                <HistoryChart
                                    mode={mode}
                                    range={range}
                                    series={visibleChart}
                                />
                                {visibleContributors.map((group) => (
                                    <ContributorBreakdownView
                                        group={group}
                                        key={group.title}
                                    />
                                ))}
                            </>
                        )}
                    </CardContent>
                </Card>
            )}
        </>
    )
}

function todayStat(label: string, summary: EnergySummary | null | undefined) {
    if (!summary) return []
    const kind = summary.kind === 'measured' ? 'Measured' : 'Estimated'
    const coverage = `Coverage ${summary.coverageLabel.toLowerCase()}`
    return [
        {
            label,
            value:
                summary.quantityKwh === null
                    ? 'Unknown'
                    : formatEnergy(summary.quantityKwh),
            detail: summary.coverageComplete
                ? `${kind} · ${coverage}`
                : `${kind} · ${coverage}. Missing periods stay unknown.`,
        },
    ]
}

function HistoryChart({
    series,
    mode,
    range,
}: {
    series: PresentedHistorySeries[]
    mode: 'power' | 'energy'
    range: HistoryRangeId
}) {
    const rows = chartRows(series, mode)
    const config = mode === 'power' ? powerChartConfig : energyChartConfig
    const keys =
        mode === 'power'
            ? (['power'] as const)
            : (['imported', 'exported'] as const).filter((key) =>
                  series.some((item) =>
                      key === 'imported'
                          ? item.metric === 'importedEnergy'
                          : item.metric === 'exportedEnergy'
                  )
              )
    return (
        <div className="space-y-6">
            {series.map((item) => (
                <SeriesFacts
                    item={item}
                    key={`${item.capabilityId}:${item.label}`}
                />
            ))}
            {rows.length === 0 ? (
                <ChartEmpty
                    description="Nothing retained falls in this range. Missing periods stay unknown."
                    title="No History in this range"
                />
            ) : (
                <ChartContainer
                    className="aspect-auto h-64 w-full min-w-0"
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
                            dataKey="start"
                            domain={['dataMin', 'dataMax']}
                            minTickGap={32}
                            scale="time"
                            tickFormatter={(value: number) =>
                                formatAxis(value, range)
                            }
                            tickLine={false}
                            tickMargin={10}
                            type="number"
                        />
                        <YAxis
                            axisLine={false}
                            tickFormatter={(value: number) =>
                                mode === 'power'
                                    ? formatAxisPower(value)
                                    : formatAxisEnergy(value)
                            }
                            tickLine={false}
                            width={48}
                        />
                        <ChartTooltip
                            content={
                                <ChartTooltipContent
                                    indicator="line"
                                    labelFormatter={(_, payload) =>
                                        formatFullTime(
                                            payload[0]?.payload?.start
                                        )
                                    }
                                />
                            }
                            cursor={false}
                        />
                        {keys.map((key) => (
                            <Line
                                connectNulls={false}
                                dataKey={key}
                                dot={false}
                                key={key}
                                stroke={`var(--color-${key})`}
                                strokeWidth={2}
                                type="monotone"
                            />
                        ))}
                    </LineChart>
                </ChartContainer>
            )}
        </div>
    )
}

function ContributorBreakdownView({
    group,
}: {
    group: PresentedContributorBreakdown
}) {
    const sections = [
        { title: 'Consuming', rows: group.consuming },
        { title: 'Producing', rows: group.producing },
    ].filter((section) => section.rows.length > 0)
    return (
        <div className="space-y-3 border-t pt-4">
            <div>
                <p className="font-medium text-sm">{group.title}</p>
                <p className="text-muted-foreground text-sm">
                    Rankings stay separate so generation does not cancel
                    consumption.
                </p>
            </div>
            {group.inconsistent ? (
                <p className="text-sm">
                    These meters disagree beyond their tolerance. Unattributed
                    energy is omitted.
                </p>
            ) : null}
            {sections.map((section) => (
                <div key={section.title}>
                    <p className="text-muted-foreground text-sm">
                        {section.title}
                    </p>
                    <ul className="mt-1 space-y-1 text-sm">
                        {section.rows.map((row) => (
                            <li
                                className="flex flex-wrap justify-between gap-2"
                                key={row.capabilityId}
                            >
                                <span>
                                    {row.rank === null ? '—' : `${row.rank}.`}{' '}
                                    {row.label}
                                </span>
                                <span className="tabular-nums">
                                    {row.quantity}
                                    {row.percentage === null
                                        ? ''
                                        : ` · ${row.percentage}`}
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
            {group.unattributed ? (
                <p className="text-sm">
                    Unattributed {group.unattributed.quantity}
                    {group.unattributed.percentage === null
                        ? ''
                        : ` · ${group.unattributed.percentage}`}
                    {group.unattributed.withinMeterTolerance
                        ? ' · Within meter tolerance'
                        : ''}
                </p>
            ) : null}
        </div>
    )
}

function SeriesFacts({ item }: { item: PresentedHistorySeries }) {
    const partial =
        item.points.some((point) => point.partial) ||
        item.designationBoundaries.length > 0
    return (
        <div className="space-y-3 text-sm">
            <p className="text-muted-foreground tabular-nums">
                {[
                    item.provenanceLabel,
                    item.resolutionLabel,
                    ...(item.sourceResolutionLabel === item.resolutionLabel
                        ? []
                        : [`Source ${item.sourceResolutionLabel}`]),
                    `Coverage ${item.coverageLabel}`,
                ].join(' · ')}
            </p>
            <p className="text-muted-foreground">
                Recording since {formatInstant(item.recordingSince)}. Available
                since{' '}
                {item.availableSince
                    ? formatInstant(item.availableSince)
                    : 'unknown'}
                .
            </p>
            {partial ? (
                <p className="text-muted-foreground">
                    A designation or timezone boundary makes part of this range
                    partial.
                </p>
            ) : null}
            <BoundaryList
                label="Designation boundaries"
                values={item.designationBoundaries}
            />
            <BoundaryList
                label="Meter epoch boundaries"
                values={item.meterEpochBoundaries}
            />
            <IntervalList intervals={item.gaps} title="History gaps" />
            <IntervalList intervals={item.missing} title="Missing periods" />
        </div>
    )
}

function BoundaryList({ label, values }: { label: string; values: string[] }) {
    if (values.length === 0) return null
    return (
        <p className="text-muted-foreground">
            {label}: {values.map((value) => formatInstant(value)).join(', ')}
        </p>
    )
}

function IntervalList({
    title,
    intervals,
}: {
    title: string
    intervals: PresentedHistorySeries['gaps']
}) {
    if (intervals.length === 0) return null
    return (
        <div>
            <p className="font-medium">{title}</p>
            <ul className="mt-1 space-y-1 text-muted-foreground">
                {intervals.map((interval) => (
                    <li
                        key={`${interval.kind}:${interval.start}:${interval.end}`}
                    >
                        {interval.safeLabel}
                        {interval.ownerReason
                            ? ` · ${interval.ownerReason}`
                            : ''}{' '}
                        ({formatInstant(interval.start)} –{' '}
                        {formatInstant(interval.end)})
                    </li>
                ))}
            </ul>
        </div>
    )
}

function NoHomeMeter({
    role,
    roleError,
    readings,
    devices,
    onSaved,
    onRetryRole,
    saveDesignation,
}: {
    role: HouseholdRole | undefined
    roleError: string | null
    readings: ReturnType<typeof buildMeterReadings>
    devices: ReturnType<typeof presentDevice>[]
    onSaved: (designation: HomeMeterDesignation) => void
    onRetryRole: () => void
    saveDesignation: (
        selection: NonNullable<ReturnType<typeof designationSelection>>
    ) => Promise<HomeMeterDesignation>
}) {
    const { view } = useCapabilityState()
    const scopes = useMemo(
        () => selectableMeterScopes(view?.capabilities ?? [], devices),
        [devices, view?.capabilities]
    )
    return (
        <>
            <Notice
                description="Nemu is not showing a Home total. Device and Component readings stay separate."
                icon={GaugeIcon}
                title="No Home meter is set"
            />
            {roleError ? (
                <Notice
                    action={<TryAgain onClick={onRetryRole} />}
                    description={roleError}
                    title="Couldn’t load your Membership role"
                    tone="destructive"
                />
            ) : null}
            {role === undefined ? (
                <Skeleton className="h-40" />
            ) : canDesignateHomeMeter(role) ? (
                <OwnerSetup
                    onSaved={onSaved}
                    saveDesignation={saveDesignation}
                    scopes={scopes}
                />
            ) : (
                <Card>
                    <CardHeader>
                        <CardTitle>An Owner chooses the Home meter</CardTitle>
                        <CardDescription>
                            Members can review individual meters. Only an Owner
                            can designate the meter that measures the Home.
                        </CardDescription>
                    </CardHeader>
                </Card>
            )}
            {readings.length === 0 ? (
                <Empty className="min-h-80 rounded-sm border">
                    <EmptyHeader>
                        <EmptyMedia variant="icon">
                            <GaugeIcon />
                        </EmptyMedia>
                        <EmptyTitle>No energy monitors reporting</EmptyTitle>
                        <EmptyDescription>
                            Add a Matter or Zigbee plug, outlet, or power strip
                            that reports power or energy to see its individual
                            readings here.
                        </EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                        <Button asChild size="sm" variant="outline">
                            <Link href="/devices">View Devices</Link>
                        </Button>
                    </EmptyContent>
                </Empty>
            ) : (
                <MeterReadingsCard readings={readings} />
            )}
        </>
    )
}

function OwnerSetup({
    scopes,
    onSaved,
    saveDesignation,
}: {
    scopes: MeterScope[]
    onSaved: (designation: HomeMeterDesignation) => void
    saveDesignation: (
        selection: NonNullable<ReturnType<typeof designationSelection>>
    ) => Promise<HomeMeterDesignation>
}) {
    const [scopeKey, setScopeKey] = useState(scopes[0]?.key)
    const scope = scopes.find((item) => item.key === scopeKey) ?? scopes[0]
    const [selectedIds, setSelectedIds] = useState<string[]>(
        scope?.choices.map((choice) => choice.capabilityId) ?? []
    )
    const [error, setError] = useState<string | null>(null)
    const [saving, setSaving] = useState(false)
    const selection = scope
        ? designationSelection(scope.choices, selectedIds)
        : null

    if (scopes.length === 0 || scope === undefined) {
        return (
            <Card>
                <CardHeader>
                    <CardTitle>Designate a Home meter</CardTitle>
                    <CardDescription>
                        No power or energy Capability is available to designate
                        yet. Voltage and current are not Home-meter quantities.
                    </CardDescription>
                </CardHeader>
            </Card>
        )
    }

    return (
        <Card>
            <CardHeader>
                <CardTitle>Designate a Home meter</CardTitle>
                <CardDescription>
                    Choose the meter that measures this Home. At least one of
                    power, imported energy, or exported energy is required.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <div className="block space-y-2 text-sm">
                    <label
                        className="text-muted-foreground"
                        htmlFor="home-meter"
                    >
                        Meter
                    </label>
                    <Select
                        onValueChange={(key) => {
                            const next = scopes.find((item) => item.key === key)
                            if (!next) return
                            setScopeKey(key)
                            setSelectedIds(
                                next.choices.map(
                                    (choice) => choice.capabilityId
                                )
                            )
                        }}
                        value={scope.key}
                    >
                        <SelectTrigger
                            aria-label="Home meter"
                            className="w-full max-w-md"
                            id="home-meter"
                        >
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                            {scopes.map((item) => (
                                <SelectItem key={item.key} value={item.key}>
                                    {item.label}
                                    {item.detail === 'Device'
                                        ? ''
                                        : ` · ${item.detail}`}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
                <fieldset className="space-y-2">
                    <legend className="text-muted-foreground text-sm">
                        Quantities
                    </legend>
                    {(
                        ['power', 'importedEnergy', 'exportedEnergy'] as const
                    ).map((kind) => (
                        <QuantityChoices
                            choices={scope.choices.filter(
                                (choice) => choice.kind === kind
                            )}
                            key={kind}
                            onChange={setSelectedIds}
                            selectedIds={selectedIds}
                        />
                    ))}
                </fieldset>
                {error ? (
                    <Notice
                        description={error}
                        title="Couldn’t save the Home meter"
                        tone="destructive"
                    />
                ) : null}
                <Button
                    disabled={selection === null || saving}
                    onClick={() => {
                        if (selection === null) return
                        setSaving(true)
                        setError(null)
                        void saveDesignation(selection)
                            .then(onSaved)
                            .catch((err: unknown) => {
                                setError(
                                    err instanceof Error
                                        ? err.message
                                        : 'Your Controller didn’t accept it.'
                                )
                            })
                            .finally(() => setSaving(false))
                    }}
                    size="sm"
                >
                    {saving ? (
                        <LoaderCircleIcon
                            className="animate-spin"
                            data-icon="inline-start"
                        />
                    ) : null}
                    {saving ? 'Saving…' : 'Save Home meter'}
                </Button>
            </CardContent>
        </Card>
    )
}

function QuantityChoices({
    choices,
    selectedIds,
    onChange,
}: {
    choices: MeterScope['choices']
    selectedIds: string[]
    onChange: (ids: string[]) => void
}) {
    if (choices.length === 0) return null
    if (choices.length === 1) {
        const choice = choices[0]
        if (choice === undefined) return null
        const checked = selectedIds.includes(choice.capabilityId)
        return (
            <label className="flex items-center gap-2 text-sm">
                <input
                    checked={checked}
                    className="size-4 accent-primary"
                    onChange={() =>
                        onChange(
                            checked
                                ? selectedIds.filter(
                                      (id) => id !== choice.capabilityId
                                  )
                                : [...selectedIds, choice.capabilityId]
                        )
                    }
                    type="checkbox"
                />
                {choice.label}
            </label>
        )
    }
    return (
        <div className="space-y-1">
            {choices.map((choice) => (
                <label
                    className="flex items-center gap-2 text-sm"
                    key={choice.capabilityId}
                >
                    <input
                        checked={selectedIds.includes(choice.capabilityId)}
                        className="size-4 accent-primary"
                        name={choice.kind}
                        onChange={() =>
                            onChange([
                                ...selectedIds.filter(
                                    (id) =>
                                        !choices.some(
                                            (item) => item.capabilityId === id
                                        )
                                ),
                                choice.capabilityId,
                            ])
                        }
                        type="radio"
                    />
                    {choice.label}
                </label>
            ))}
        </div>
    )
}

function EnergyPageFrame({ children }: { children: React.ReactNode }) {
    return (
        <Page>
            <PageHeader
                actions={
                    <p className="text-muted-foreground text-xs">
                        Local-only data
                    </p>
                }
                description="Home energy stays on your Controller. A designated meter supplies only the quantities it supports."
                title="Energy"
            />
            {children}
        </Page>
    )
}

function MeterReadingsCard({ readings }: { readings: MeterReading[] }) {
    return (
        <Card>
            <CardHeader className="border-b">
                <CardTitle>Individual meter readings</CardTitle>
                <CardDescription>
                    Direct Device and Component values. Nemu does not add them
                    together.
                </CardDescription>
                <CardAction>
                    <p className="text-muted-foreground text-xs">
                        {readings.length}{' '}
                        {readings.length === 1 ? 'meter' : 'meters'}
                    </p>
                </CardAction>
            </CardHeader>
            <CardContent className="divide-y p-0">
                {readings.map((reading) => (
                    <Link
                        className="group flex flex-col gap-4 px-6 py-4 transition-colors hover:bg-muted/40 sm:flex-row sm:items-center"
                        href={`/devices/${encodeURIComponent(reading.device.id)}`}
                        key={reading.id}
                    >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                            <div className="flex size-10 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground group-hover:bg-accent group-hover:text-foreground">
                                <DeviceIcon
                                    category={reading.device.category}
                                />
                            </div>
                            <div className="min-w-0">
                                <div className="flex min-w-0 items-center gap-2">
                                    <p className="truncate font-heading font-medium">
                                        {reading.name}
                                    </p>
                                    <span
                                        aria-hidden="true"
                                        className={`size-1.5 shrink-0 rounded-full ${
                                            reading.online
                                                ? 'bg-primary'
                                                : 'bg-muted-foreground/40'
                                        }`}
                                    />
                                </div>
                                <p className="truncate text-muted-foreground text-xs">
                                    {reading.scope} ·{' '}
                                    {reading.scope === 'Device'
                                        ? getCategoryLabel(
                                              reading.device.category
                                          )
                                        : reading.device.name}{' '}
                                    · {reading.online ? 'Online' : 'Offline'}
                                </p>
                            </div>
                        </div>
                        <div className="grid grid-cols-2 gap-5 sm:w-64 sm:shrink-0">
                            <Reading
                                label={
                                    reading.online
                                        ? 'Power'
                                        : 'Last known power'
                                }
                                stale={!reading.online}
                                value={
                                    reading.power === undefined
                                        ? '—'
                                        : formatPower(reading.power)
                                }
                            />
                            <Reading
                                label="Energy counter"
                                stale={!reading.online}
                                value={
                                    reading.energy === undefined
                                        ? '—'
                                        : formatEnergy(reading.energy)
                                }
                            />
                        </div>
                        <ArrowUpRightIcon className="hidden size-4 shrink-0 text-muted-foreground sm:block" />
                    </Link>
                ))}
            </CardContent>
        </Card>
    )
}

function Reading({
    label,
    value,
    stale,
}: {
    label: string
    value: string
    stale: boolean
}) {
    return (
        <div className="min-w-0">
            <p className="text-muted-foreground text-xs">{label}</p>
            <p
                className={`mt-1 truncate font-medium text-sm tabular-nums ${
                    stale ? 'text-muted-foreground' : ''
                }`}
            >
                {value}
            </p>
        </div>
    )
}

function ChartEmpty({
    title,
    description,
}: {
    title: string
    description: string
}) {
    return (
        <Empty className="min-h-64 p-6">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <ZapIcon />
                </EmptyMedia>
                <EmptyTitle>{title}</EmptyTitle>
                <EmptyDescription>{description}</EmptyDescription>
            </EmptyHeader>
        </Empty>
    )
}

function EnergyState({
    title,
    description,
    onAction,
    icon: Icon,
}: {
    title: string
    description: string
    onAction: () => void
    icon: typeof TriangleAlertIcon
}) {
    return (
        <Empty className="min-h-80 rounded-sm border">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <Icon />
                </EmptyMedia>
                <EmptyTitle>{title}</EmptyTitle>
                <EmptyDescription>{description}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <TryAgain onClick={onAction} />
            </EmptyContent>
        </Empty>
    )
}

function TryAgain({ onClick }: { onClick: () => void }) {
    return (
        <Button onClick={onClick} size="sm" variant="outline">
            <RefreshCwIcon data-icon="inline-start" />
            Try again
        </Button>
    )
}

function EnergySkeleton() {
    return (
        <EnergyPageFrame>
            <Skeleton className="h-28" />
            <Skeleton className="h-[26rem]" />
        </EnergyPageFrame>
    )
}

function chartRows(
    series: PresentedHistorySeries[],
    mode: 'power' | 'energy'
): Array<{
    start: number
    partial: boolean
    power: number | null
    imported: number | null
    exported: number | null
}> {
    const relevant = series.filter((item) =>
        mode === 'power' ? item.metric === 'power' : item.unit === 'kWh'
    )
    const byStart = new Map<
        number,
        {
            start: number
            partial: boolean
            power: number | null
            imported: number | null
            exported: number | null
        }
    >()
    const ensure = (start: number) => {
        const existing = byStart.get(start)
        if (existing) return existing
        const row = {
            start,
            partial: false,
            power: null,
            imported: null,
            exported: null,
        }
        byStart.set(start, row)
        return row
    }
    for (const item of relevant) {
        const key =
            item.metric === 'exportedEnergy'
                ? 'exported'
                : item.metric === 'power'
                  ? 'power'
                  : 'imported'
        for (const point of item.points) {
            const start = Date.parse(point.start)
            if (!Number.isFinite(start)) continue
            const row = ensure(start)
            if (point.value !== null && row[key] === null)
                row[key] = point.value
            row.partial = row.partial || point.partial
        }
        for (const interval of [...item.gaps, ...item.missing]) {
            const start = Date.parse(interval.start)
            if (!Number.isFinite(start)) continue
            ensure(start)
        }
    }
    return [...byStart.values()].sort((left, right) => left.start - right.start)
}

function formatAxis(timestamp: number, range: HistoryRangeId): string {
    if (!Number.isFinite(timestamp)) return ''
    if (range === '24h') {
        return new Intl.DateTimeFormat('en', {
            hour: 'numeric',
            minute: '2-digit',
        }).format(timestamp)
    }
    if (range === '12mo') {
        return new Intl.DateTimeFormat('en', {
            month: 'short',
            year: '2-digit',
        }).format(timestamp)
    }
    return new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
    }).format(timestamp)
}

function formatAxisPower(value: number): string {
    if (Math.abs(value) >= 1_000) {
        return `${new Intl.NumberFormat('en', {
            maximumFractionDigits: 1,
        }).format(value / 1_000)}k`
    }
    return new Intl.NumberFormat('en', { maximumFractionDigits: 0 }).format(
        value
    )
}

function formatAxisEnergy(value: number): string {
    return new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(
        value
    )
}

function formatFullTime(timestamp: unknown): string {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
        return 'Unknown period'
    }
    return new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    }).format(timestamp)
}

function formatInstant(iso: string): string {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return iso
    return new Intl.DateTimeFormat('en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    }).format(date)
}
