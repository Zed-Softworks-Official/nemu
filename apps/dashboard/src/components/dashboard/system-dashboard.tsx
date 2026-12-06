'use client'

import {
    type HomeNetworkReach,
    useController,
    useControllerSession,
} from '@nemu/controller'
import {
    formatReading,
    formatSince,
    formatUsage,
    hasServiceLog,
    levelLabel,
    releaseChannelLabel,
    replacedNotice,
    serviceLabel,
    serviceStatusLabel,
    trustworthyTimeFact,
} from '@nemu/controller/system'
import type {
    Reading,
    ReadingLevel,
    ServiceReport,
    SystemStatus,
} from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import {
    LogsIcon,
    RefreshCwIcon,
    ServerOffIcon,
    ShieldCheckIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { type ReactNode, useEffect, useState } from 'react'
import { lastUpdatedLabel } from '~/lib/system-presentation'
import { PageHeader } from './page-header'
import { SystemHealthTrend } from './system-health-trend'

export const SYSTEM_STATUS_POLL_MS = 5_000

type Snapshot = { status: SystemStatus; readAt: number }

export function SystemDashboard() {
    const { status, unreachable, getSystemStatus, reprobe } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const isOwner = useIsOwner()
    const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
    const [readFailed, setReadFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const now = useNow(SYSTEM_STATUS_POLL_MS)

    useEffect(() => {
        if (!connected) return
        let cancelled = false
        const read = () => {
            getSystemStatus().then(
                (next) => {
                    if (cancelled) return
                    setSnapshot({ status: next, readAt: Date.now() })
                    setReadFailed(false)
                },
                () => {
                    if (!cancelled) setReadFailed(true)
                }
            )
        }
        read()
        const timer = setInterval(read, SYSTEM_STATUS_POLL_MS)
        return () => {
            cancelled = true
            clearInterval(timer)
        }
    }, [attempt, connected, getSystemStatus])

    const stale = !connected || unreachable !== null || readFailed

    return (
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
            <PageHeader
                actions={
                    <Badge variant="outline">
                        <ShieldCheckIcon data-icon="inline-start" />
                        Local-only data
                    </Badge>
                }
                description="Your Controller’s own health. Readings refresh every 5 seconds while this page is open."
                eyebrow="Controller health"
                title="System"
            />
            {unreachable ? (
                <UnreachableBanner
                    homeNetwork={unreachable.homeNetwork}
                    lastUpdated={
                        snapshot ? lastUpdatedLabel(snapshot.readAt, now) : null
                    }
                    onReconnect={() => void reprobe()}
                    relay={unreachable.relay}
                />
            ) : readFailed ? (
                <Notice
                    action="Retry"
                    description={
                        snapshot
                            ? `Showing readings ${lastUpdatedLabel(snapshot.readAt, now)}.`
                            : 'Nemu could not read the System status from your Controller.'
                    }
                    icon={TriangleAlertIcon}
                    onAction={() => setAttempt((n) => n + 1)}
                    title="System status could not be refreshed"
                />
            ) : null}
            {snapshot ? (
                <SystemReadings
                    isOwner={isOwner}
                    stale={stale}
                    status={snapshot.status}
                />
            ) : stale ? null : (
                <SystemSkeleton />
            )}
            {connected || snapshot ? (
                <SystemHealthTrend
                    now={now}
                    services={snapshot?.status.services ?? []}
                    stale={stale}
                />
            ) : null}
        </div>
    )
}

/** Whether this session is an Owner's, as last reported while connected. */
function useIsOwner(): boolean {
    const role = useControllerSession()?.role
    const [isOwner, setIsOwner] = useState(false)
    useEffect(() => {
        if (role) setIsOwner(role === 'owner')
    }, [role])
    return isOwner
}

function SystemReadings({
    status,
    stale,
    isOwner,
}: {
    status: SystemStatus
    stale: boolean
    isOwner: boolean
}) {
    const { identity, host, storage } = status
    const clock = trustworthyTimeFact(status.trustworthyTime)
    const replaced = replacedNotice(status.replaced)
    return (
        <section
            aria-label="System readings"
            className={cn(
                'flex flex-col gap-6 transition-opacity',
                stale && 'opacity-50 grayscale'
            )}
            data-stale={stale}
        >
            {replaced ? (
                <p className="text-destructive text-sm">{replaced}</p>
            ) : null}
            <div className="grid gap-4 md:grid-cols-3">
                <ReadingCard label="CPU" reading={host.cpu} />
                <ReadingCard
                    label="CPU temperature"
                    reading={host.cpuTemperature}
                />
                <ReadingCard
                    label="Memory"
                    of={host.memoryTotal}
                    reading={host.memoryUsed}
                />
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
                <Card>
                    <CardHeader>
                        <CardTitle>Storage</CardTitle>
                        <CardDescription>
                            The disk holding Home data, and what uses it.
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        <dl className="grid gap-4 sm:grid-cols-2">
                            <ReadingFact
                                label="Disk used"
                                of={storage.diskTotal}
                                reading={storage.diskUsed}
                            />
                            <ReadingFact
                                label="Disk free"
                                reading={storage.diskFree}
                            />
                            <ReadingFact
                                label="Database size"
                                reading={storage.databaseSize}
                            />
                            <ReadingFact
                                label="History"
                                of={storage.historyBudget}
                                reading={storage.historyUsage}
                            />
                            <ReadingFact
                                label="Free-space floor"
                                reading={storage.freeSpaceFloor}
                            />
                        </dl>
                    </CardContent>
                </Card>
                <Card>
                    <CardHeader>
                        <CardTitle>Controller</CardTitle>
                        <CardDescription>
                            What this Controller is running, and on what.
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        <dl className="grid gap-4 sm:grid-cols-2">
                            <Fact
                                label="Platform version"
                                value={identity.platformVersion}
                            />
                            <Fact
                                label="Release channel"
                                value={
                                    identity.releaseChannel
                                        ? releaseChannelLabel[
                                              identity.releaseChannel
                                          ]
                                        : null
                                }
                            />
                            <ReadingFact
                                label="Core uptime"
                                reading={identity.coreUptime}
                            />
                            <ReadingFact
                                label="Host uptime"
                                reading={identity.hostUptime}
                            />
                            <Fact
                                label={
                                    identity.hardware?.kind === 'architecture'
                                        ? 'Architecture'
                                        : 'Hardware'
                                }
                                value={identity.hardware?.name ?? null}
                            />
                            <Fact
                                label="Controller ID"
                                mono
                                value={identity.controllerId}
                            />
                            {clock ? (
                                <Fact
                                    badge={<ToneBadge tone={clock.level} />}
                                    label="Clock"
                                    level={clock.level}
                                    tone={clock.level}
                                    value={clock.value}
                                />
                            ) : null}
                        </dl>
                        {clock?.note ? (
                            <p className="mt-4 text-sm text-warning">
                                {clock.note}
                            </p>
                        ) : null}
                    </CardContent>
                </Card>
            </div>
            <ServicesCard isOwner={isOwner} services={status.services} />
        </section>
    )
}

const toneText: Record<ReadingLevel, string> = {
    ok: 'text-foreground',
    warning: 'text-warning',
    critical: 'text-destructive',
    unavailable: 'text-muted-foreground',
}

function shownValue(reading: Reading, of: Reading | undefined) {
    return of ? formatUsage(reading, of) : formatReading(reading)
}

function ReadingCard({
    label,
    reading,
    of,
}: {
    label: string
    reading: Reading
    of?: Reading
}) {
    const tone = reading.level
    return (
        <Card size="sm">
            <CardContent>
                <dl>
                    <div data-level={reading.level}>
                        <div className="flex items-center justify-between gap-2">
                            <dt className="text-muted-foreground text-xs">
                                {label}
                            </dt>
                            <ToneBadge tone={tone} />
                        </div>
                        <dd
                            className={cn(
                                'mt-1 font-heading font-semibold text-2xl tabular-nums tracking-tight',
                                toneText[tone]
                            )}
                        >
                            {shownValue(reading, of) ?? levelLabel.unavailable}
                        </dd>
                    </div>
                </dl>
            </CardContent>
        </Card>
    )
}

function ReadingFact({
    label,
    reading,
    of,
}: {
    label: string
    reading: Reading
    of?: Reading
}) {
    const tone = reading.level
    return (
        <Fact
            badge={<ToneBadge tone={tone} />}
            label={label}
            level={reading.level}
            tone={tone}
            value={shownValue(reading, of)}
        />
    )
}

function Fact({
    label,
    value,
    level,
    tone = value === null ? 'unavailable' : 'ok',
    badge,
    mono = false,
}: {
    label: string
    value: string | null
    level?: Reading['level']
    tone?: ReadingLevel
    badge?: ReactNode
    mono?: boolean
}) {
    return (
        <div className="min-w-0" data-level={level}>
            <dt className="flex items-center gap-2 text-muted-foreground text-xs">
                {label}
                {badge}
            </dt>
            <dd
                className={cn(
                    'mt-1 truncate font-medium text-sm tabular-nums',
                    mono && 'font-mono',
                    toneText[tone]
                )}
            >
                {value ?? levelLabel.unavailable}
            </dd>
        </div>
    )
}

function ToneBadge({ tone }: { tone: ReadingLevel }) {
    if (tone === 'warning') {
        return <Badge variant="warning-soft">{levelLabel.warning}</Badge>
    }
    if (tone === 'critical') {
        return <Badge variant="destructive">{levelLabel.critical}</Badge>
    }
    return null
}

function ServicesCard({
    services,
    isOwner,
}: {
    services: ServiceReport[]
    isOwner: boolean
}) {
    const now = Date.now()
    return (
        <Card>
            <CardHeader>
                <CardTitle>Services</CardTitle>
                <CardDescription>
                    Each part of the platform, and how long it has been in its
                    current state.
                </CardDescription>
            </CardHeader>
            <CardContent>
                <ul aria-label="Services" className="divide-y">
                    {services.map((report) => (
                        <li
                            className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                            data-level={report.level}
                            key={report.service}
                        >
                            <span className="font-medium text-sm">
                                {serviceLabel(report.service)}
                            </span>
                            <span className="flex items-center gap-3">
                                <ServiceSince now={now} since={report.since} />
                                <ServiceBadge report={report} />
                                {isOwner && hasServiceLog(report.service) ? (
                                    <Button asChild size="sm" variant="ghost">
                                        <Link
                                            aria-label={`Open ${serviceLabel(report.service)} log`}
                                            href={`/system/services/${report.service}/log`}
                                        >
                                            <LogsIcon data-icon="inline-start" />
                                            Log
                                        </Link>
                                    </Button>
                                ) : null}
                            </span>
                        </li>
                    ))}
                </ul>
            </CardContent>
        </Card>
    )
}

function ServiceSince({ since, now }: { since: string; now: number }) {
    const duration = formatSince(since, now)
    return (
        <time
            className="text-muted-foreground text-xs"
            dateTime={since}
            title={new Date(since).toLocaleString()}
        >
            for {duration}
        </time>
    )
}

const serviceBadgeVariant = {
    ok: 'soft',
    warning: 'warning-soft',
    critical: 'destructive',
    unavailable: 'soft',
} as const satisfies Record<ReadingLevel, string>

function ServiceBadge({ report }: { report: ServiceReport }) {
    return (
        <Badge variant={serviceBadgeVariant[report.level]}>
            {serviceStatusLabel[report.status]}
        </Badge>
    )
}

function UnreachableBanner({
    homeNetwork,
    relay,
    lastUpdated,
    onReconnect,
}: {
    homeNetwork: HomeNetworkReach
    relay: boolean
    lastUpdated: string | null
    onReconnect: () => void
}) {
    return (
        <Notice
            action="Reconnect"
            description={
                lastUpdated
                    ? `These readings are not live: ${lastUpdated}.`
                    : 'Nemu has no readings from this Controller yet.'
            }
            icon={ServerOffIcon}
            onAction={onReconnect}
            title="Controller unreachable"
        >
            <ul className="mt-2 flex flex-wrap gap-2">
                <Reachability label="Home network" reachable={homeNetwork} />
                <Reachability
                    label="Relay"
                    reachable={relay ? 'reached' : 'unreached'}
                />
            </ul>
        </Notice>
    )
}

const reachabilityLabel = {
    reached: 'reachable from this device',
    unreached: 'not reachable from this device',
    unknown: 'unknown from this device',
} as const

function Reachability({
    label,
    reachable,
}: {
    label: string
    reachable: HomeNetworkReach
}) {
    return (
        <li>
            <Badge
                variant={reachable === 'unreached' ? 'destructive' : 'outline'}
            >
                {label}: {reachabilityLabel[reachable]}
            </Badge>
        </li>
    )
}

function Notice({
    title,
    description,
    action,
    onAction,
    icon: Icon,
    children,
}: {
    title: string
    description: string
    action: string
    onAction: () => void
    icon: typeof TriangleAlertIcon
    children?: ReactNode
}) {
    return (
        <div
            className="flex flex-col gap-3 rounded-sm border border-destructive/20 bg-destructive/5 p-4 sm:flex-row sm:items-center"
            role="alert"
        >
            <Icon className="size-5 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">{title}</p>
                <p className="text-muted-foreground text-sm">{description}</p>
                {children}
            </div>
            <Button onClick={onAction} size="sm" variant="outline">
                <RefreshCwIcon data-icon="inline-start" />
                {action}
            </Button>
        </div>
    )
}

function SystemSkeleton() {
    return (
        <div className="flex flex-col gap-6">
            <div className="grid gap-4 md:grid-cols-3">
                <Skeleton className="h-24" />
                <Skeleton className="h-24" />
                <Skeleton className="h-24" />
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
                <Skeleton className="h-56" />
                <Skeleton className="h-56" />
            </div>
            <Skeleton className="h-72" />
        </div>
    )
}

function useNow(intervalMs: number): number {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), intervalMs)
        return () => clearInterval(timer)
    }, [intervalMs])
    return now
}
