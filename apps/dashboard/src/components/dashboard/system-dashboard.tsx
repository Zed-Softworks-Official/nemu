'use client'

import { type HomeNetworkReach, useController } from '@nemu/controller'
import type {
    ReadingLevel,
    ServiceReport,
    ServiceStatus,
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
    RefreshCwIcon,
    ServerOffIcon,
    ShieldCheckIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import {
    formatDuration,
    formatReading,
    formatUsage,
    lastUpdatedLabel,
    levelLabel,
    serviceLabel,
} from '~/lib/system-presentation'
import { PageHeader } from './page-header'
import { SystemHealthTrend } from './system-health-trend'

export const SYSTEM_STATUS_POLL_MS = 5_000

type Snapshot = { status: SystemStatus; readAt: number }

export function SystemDashboard() {
    const { status, unreachable, getSystemStatus, reprobe } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'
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

    const stale = unreachable !== null || readFailed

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
                <SystemReadings stale={stale} status={snapshot.status} />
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

function SystemReadings({
    status,
    stale,
}: {
    status: SystemStatus
    stale: boolean
}) {
    const { identity, host, storage } = status
    return (
        <section
            aria-label="System readings"
            className={cn(
                'flex flex-col gap-6 transition-opacity',
                stale && 'opacity-50 grayscale'
            )}
            data-stale={stale}
        >
            <div className="grid gap-4 md:grid-cols-3">
                <ReadingCard
                    label="CPU"
                    level={host.cpu.level}
                    value={formatReading(host.cpu)}
                />
                <ReadingCard
                    label="CPU temperature"
                    level={host.cpuTemperature.level}
                    value={formatReading(host.cpuTemperature)}
                />
                <ReadingCard
                    label="Memory"
                    level={host.memoryUsed.level}
                    value={formatUsage(host.memoryUsed, host.memoryTotal)}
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
                            <Fact
                                label="Disk used"
                                level={storage.diskUsed.level}
                                value={formatUsage(
                                    storage.diskUsed,
                                    storage.diskTotal
                                )}
                            />
                            <Fact
                                label="Disk free"
                                level={storage.diskFree.level}
                                value={formatReading(storage.diskFree)}
                            />
                            <Fact
                                label="Database size"
                                level={storage.databaseSize.level}
                                value={formatReading(storage.databaseSize)}
                            />
                            <Fact
                                label="History"
                                level={storage.historyUsage.level}
                                value={formatUsage(
                                    storage.historyUsage,
                                    storage.historyBudget
                                )}
                            />
                            <Fact
                                label="Free-space floor"
                                level={storage.freeSpaceFloor.level}
                                value={formatReading(storage.freeSpaceFloor)}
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
                                        ? capitalize(identity.releaseChannel)
                                        : null
                                }
                            />
                            <Fact
                                label="Core uptime"
                                level={identity.coreUptime.level}
                                value={formatReading(identity.coreUptime)}
                            />
                            <Fact
                                label="Host uptime"
                                level={identity.hostUptime.level}
                                value={formatReading(identity.hostUptime)}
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
                        </dl>
                    </CardContent>
                </Card>
            </div>
            <ServicesCard services={status.services} />
        </section>
    )
}

const levelText: Record<ReadingLevel, string> = {
    ok: 'text-foreground',
    warning: 'text-warning',
    critical: 'text-destructive',
    unavailable: 'text-muted-foreground',
}

function ReadingCard({
    label,
    level,
    value,
}: {
    label: string
    level: ReadingLevel
    value: string | null
}) {
    return (
        <Card size="sm">
            <CardContent>
                <dl>
                    <div data-level={level}>
                        <div className="flex items-center justify-between gap-2">
                            <dt className="text-muted-foreground text-xs">
                                {label}
                            </dt>
                            <LevelBadge level={level} />
                        </div>
                        <dd
                            className={cn(
                                'mt-1 font-heading font-semibold text-2xl tabular-nums tracking-tight',
                                levelText[level]
                            )}
                        >
                            {value ?? levelLabel.unavailable}
                        </dd>
                    </div>
                </dl>
            </CardContent>
        </Card>
    )
}

function Fact({
    label,
    value,
    level,
    mono = false,
}: {
    label: string
    value: string | null
    level?: ReadingLevel
    mono?: boolean
}) {
    const shown = value === null ? 'unavailable' : (level ?? 'ok')
    return (
        <div className="min-w-0" data-level={level}>
            <dt className="flex items-center gap-2 text-muted-foreground text-xs">
                {label}
                {level ? <LevelBadge level={level} /> : null}
            </dt>
            <dd
                className={cn(
                    'mt-1 truncate font-medium text-sm tabular-nums',
                    mono && 'font-mono',
                    levelText[shown]
                )}
            >
                {value ?? levelLabel.unavailable}
            </dd>
        </div>
    )
}

function LevelBadge({ level }: { level: ReadingLevel }) {
    if (level === 'warning') {
        return <Badge variant="warning-soft">{levelLabel.warning}</Badge>
    }
    if (level === 'critical') {
        return <Badge variant="destructive">{levelLabel.critical}</Badge>
    }
    return null
}

const serviceStatusLabel: Record<ServiceStatus, string> = {
    up: 'Up',
    degraded: 'Degraded',
    down: 'Down',
}

function ServicesCard({ services }: { services: ServiceReport[] }) {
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
                                <time
                                    className="text-muted-foreground text-xs"
                                    dateTime={report.since}
                                    title={new Date(
                                        report.since
                                    ).toLocaleString()}
                                >
                                    for{' '}
                                    {formatDuration(
                                        Math.max(
                                            0,
                                            (now - Date.parse(report.since)) /
                                                1000
                                        )
                                    )}
                                </time>
                                <ServiceBadge report={report} />
                            </span>
                        </li>
                    ))}
                </ul>
            </CardContent>
        </Card>
    )
}

function ServiceBadge({ report }: { report: ServiceReport }) {
    const variant =
        report.level === 'critical'
            ? 'destructive'
            : report.level === 'warning'
              ? 'warning-soft'
              : 'soft'
    return <Badge variant={variant}>{serviceStatusLabel[report.status]}</Badge>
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
                <Reachability label="Relay" reachable={relay} />
            </ul>
        </Notice>
    )
}

const reachabilityLabel = {
    true: 'reachable from this device',
    false: 'not reachable from this device',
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
            <Badge variant={reachable === false ? 'destructive' : 'outline'}>
                {label}: {reachabilityLabel[`${reachable}`]}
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
            className="flex flex-col gap-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 sm:flex-row sm:items-center"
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

function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1)
}
