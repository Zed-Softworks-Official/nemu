'use client'

import {
    type HomeNetworkReach,
    useController,
    useControllerSession,
} from '@nemu/controller'
import {
    offersServiceRestart,
    type ServiceRestartRefusal,
    serviceRestartConfirmation,
    serviceRestartNote,
    serviceRestartRefusal,
} from '@nemu/controller/service-restart'
import {
    formatReading,
    formatReadingAge,
    formatSince,
    formatUsage,
    hasServiceLog,
    levelLabel,
    releaseChannelLabel,
    replacedNotice,
    serviceLabel,
    serviceStatusLabel,
    trustworthyTimeFact,
    zigbeeCoordinatorNote,
} from '@nemu/controller/system'
import type {
    Reading,
    ReadingLevel,
    ServiceReport,
    SystemStatus,
    ZigbeeCoordinator,
} from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import {
    LoaderCircleIcon,
    LogsIcon,
    RefreshCwIcon,
    RotateCwIcon,
    ServerOffIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { lastUpdatedLabel } from '~/lib/system-presentation'
import { Page } from './page'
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
    const reads = useRef({ issued: 0, settled: 0 })
    const now = useNow(SYSTEM_STATUS_POLL_MS)

    const read = useCallback(async () => {
        reads.current.issued += 1
        const turn = reads.current.issued
        const settle = () => {
            if (turn <= reads.current.settled) return false
            reads.current.settled = turn
            return true
        }
        try {
            const next = await getSystemStatus()
            if (!settle()) return
            setSnapshot({ status: next, readAt: Date.now() })
            setReadFailed(false)
        } catch {
            if (settle()) setReadFailed(true)
        }
    }, [getSystemStatus])

    useEffect(() => {
        if (!connected) return
        const { current } = reads
        void read()
        const timer = setInterval(() => void read(), SYSTEM_STATUS_POLL_MS)
        return () => {
            current.settled = current.issued
            clearInterval(timer)
        }
    }, [connected, read])

    const stale = !connected || unreachable !== null || readFailed

    return (
        <Page>
            <PageHeader
                actions={
                    <p className="text-muted-foreground text-xs">
                        Local-only data
                    </p>
                }
                description="Your Controller’s own health. Readings refresh every 5 seconds while this page is open."
                title="System"
            />
            {unreachable ? (
                <UnreachableBanner
                    homeNetwork={unreachable.homeNetwork}
                    lastUpdated={
                        snapshot ? lastUpdatedLabel(snapshot.readAt, now) : null
                    }
                    onRetry={() => void reprobe()}
                    relay={unreachable.relay}
                />
            ) : readFailed ? (
                snapshot ? (
                    <Notice
                        action={<TryAgain onClick={() => void read()} />}
                        description={`Showing readings ${lastUpdatedLabel(snapshot.readAt, now)}.`}
                        title="Couldn’t refresh the System status"
                        tone="destructive"
                    />
                ) : (
                    <Empty className="min-h-80 border" role="alert">
                        <EmptyHeader>
                            <EmptyMedia variant="icon">
                                <TriangleAlertIcon />
                            </EmptyMedia>
                            <EmptyTitle>
                                Couldn’t load the System status
                            </EmptyTitle>
                            <EmptyDescription>
                                Your Controller didn’t return its readings.
                            </EmptyDescription>
                        </EmptyHeader>
                        <EmptyContent>
                            <TryAgain onClick={() => void read()} />
                        </EmptyContent>
                    </Empty>
                )
            ) : stale && snapshot ? (
                <p className="text-muted-foreground text-sm">
                    Last updated {formatReadingAge(snapshot.readAt, now)}.
                </p>
            ) : null}
            {snapshot ? (
                <SystemReadings
                    isOwner={isOwner}
                    onRestartAsked={read}
                    stale={stale}
                    status={snapshot.status}
                />
            ) : unreachable ||
              readFailed ||
              status.mode === 'offline' ? null : (
                <SystemSkeleton />
            )}
            {connected || snapshot ? (
                <SystemHealthTrend
                    now={now}
                    services={snapshot?.status.services ?? []}
                    stale={stale}
                />
            ) : null}
        </Page>
    )
}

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
    onRestartAsked,
}: {
    status: SystemStatus
    stale: boolean
    isOwner: boolean
    onRestartAsked: () => Promise<void>
}) {
    const { identity, host, storage } = status
    const clock = trustworthyTimeFact(status.trustworthyTime)
    const replaced = replacedNotice(status.replaced)
    return (
        <section
            aria-label="System readings"
            className={cn(
                'flex flex-col gap-6',
                stale && 'grayscale [&_dd]:text-muted-foreground'
            )}
            data-stale={stale}
        >
            {replaced ? <Notice title={replaced} tone="destructive" /> : null}
            <Card className="gap-0 py-0">
                <dl className="grid divide-y md:grid-cols-3 md:divide-x md:divide-y-0">
                    <HeadlineReading label="CPU" reading={host.cpu} />
                    <HeadlineReading
                        label="CPU temperature"
                        reading={host.cpuTemperature}
                    />
                    <HeadlineReading
                        label="Memory"
                        of={host.memoryTotal}
                        reading={host.memoryUsed}
                    />
                </dl>
            </Card>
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
                                mono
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
                            <Fact
                                badge={<ToneBadge tone={clock.level} />}
                                label="Clock"
                                level={clock.level}
                                value={clock.value}
                            />
                        </dl>
                        {clock.note ? (
                            <p className="mt-4 text-muted-foreground text-sm">
                                {clock.note}
                            </p>
                        ) : null}
                    </CardContent>
                </Card>
            </div>
            <ServicesCard
                isOwner={isOwner}
                onRestartAsked={onRestartAsked}
                services={status.services}
                stale={stale}
                zigbeeCoordinator={status.zigbeeCoordinator}
            />
        </section>
    )
}

function shownValue(reading: Reading, of: Reading | undefined) {
    return of ? formatUsage(reading, of) : formatReading(reading)
}

function HeadlineReading({
    label,
    reading,
    of,
}: {
    label: string
    reading: Reading
    of?: Reading
}) {
    return (
        <div className="px-6 py-5" data-level={reading.level}>
            <dt className="flex min-h-6 items-center justify-between gap-2 text-muted-foreground text-xs">
                {label}
                <ToneBadge tone={reading.level} />
            </dt>
            <dd
                className={cn(
                    'mt-1 font-heading font-medium text-2xl tabular-nums tracking-tight',
                    reading.level === 'unavailable' && 'text-muted-foreground'
                )}
            >
                {shownValue(reading, of) ?? levelLabel.unavailable}
            </dd>
        </div>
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
    return (
        <Fact
            badge={<ToneBadge tone={reading.level} />}
            label={label}
            level={reading.level}
            value={shownValue(reading, of)}
        />
    )
}

function Fact({
    label,
    value,
    level,
    badge,
    mono = false,
}: {
    label: string
    value: string | null
    level?: Reading['level']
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
                    value === null && 'text-muted-foreground'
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
    stale,
    zigbeeCoordinator,
    onRestartAsked,
}: {
    services: ServiceReport[]
    zigbeeCoordinator: ZigbeeCoordinator | null
    isOwner: boolean
    stale: boolean
    onRestartAsked: () => Promise<void>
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
                        <ServiceRow
                            isOwner={isOwner}
                            key={report.service}
                            note={zigbeeCoordinatorNote(
                                report,
                                zigbeeCoordinator
                            )}
                            now={now}
                            onRestartAsked={onRestartAsked}
                            report={report}
                            stale={stale}
                        />
                    ))}
                </ul>
            </CardContent>
        </Card>
    )
}

function ServiceRow({
    report,
    note,
    isOwner,
    stale,
    now,
    onRestartAsked,
}: {
    report: ServiceReport
    note: string | null
    isOwner: boolean
    stale: boolean
    now: number
    onRestartAsked: () => Promise<void>
}) {
    const { restartService } = useController()
    const [asking, setAsking] = useState(false)
    const [refusal, setRefusal] = useState<ServiceRestartRefusal | null>(null)
    const label = serviceLabel(report.service)

    async function restart() {
        setAsking(true)
        setRefusal(null)
        try {
            await restartService(report.service)
        } catch (error) {
            setRefusal(serviceRestartRefusal(error))
        }
        await onRestartAsked()
        setAsking(false)
    }

    return (
        <li
            className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0"
            data-level={report.level}
        >
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <span className="font-medium text-sm">{label}</span>
                <span className="flex items-center gap-3">
                    <ServiceSince now={now} since={report.since} />
                    <ServiceBadge report={report} />
                    {offersServiceRestart(report, { isOwner, stale }) ? (
                        <RestartButton
                            asking={asking}
                            onConfirm={() => void restart()}
                            service={report.service}
                        />
                    ) : null}
                    {isOwner && hasServiceLog(report.service) ? (
                        <Button asChild size="sm" variant="ghost">
                            <Link
                                aria-label={`Open ${label} log`}
                                href={`/system/services/${report.service}/log`}
                            >
                                <LogsIcon data-icon="inline-start" />
                                Log
                            </Link>
                        </Button>
                    ) : null}
                </span>
            </div>
            {note ? (
                <p className="text-muted-foreground text-sm">{note}</p>
            ) : null}
            <LatestRestart isOwner={isOwner} now={now} report={report} />
            {refusal && report.status === 'down' ? (
                <Notice
                    description={refusal.message}
                    title={`Couldn’t restart ${label}`}
                    tone="destructive"
                >
                    {refusal.command ? (
                        <code className="mt-2 block w-fit select-all rounded-sm bg-muted px-2 py-1 font-mono text-foreground text-xs">
                            {refusal.command}
                        </code>
                    ) : null}
                </Notice>
            ) : null}
        </li>
    )
}

function RestartButton({
    service,
    asking,
    onConfirm,
}: {
    service: string
    asking: boolean
    onConfirm: () => void
}) {
    const { title, body, action } = serviceRestartConfirmation(service)
    return (
        <AlertDialog>
            <AlertDialogTrigger asChild>
                <Button
                    aria-label={
                        asking ? undefined : `Restart ${serviceLabel(service)}`
                    }
                    disabled={asking}
                    size="sm"
                    variant="outline"
                >
                    {asking ? (
                        <LoaderCircleIcon
                            className="animate-spin"
                            data-icon="inline-start"
                        />
                    ) : (
                        <RotateCwIcon data-icon="inline-start" />
                    )}
                    {asking ? 'Starting…' : 'Restart'}
                </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>{title}</AlertDialogTitle>
                    <AlertDialogDescription>{body}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={onConfirm}>
                        {action}
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}

function LatestRestart({
    report,
    isOwner,
    now,
}: {
    report: ServiceReport
    isOwner: boolean
    now: number
}) {
    const note = serviceRestartNote(report, now)
    if (note === null) return null
    return (
        <p className="flex flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
            {note.kind === 'running' ? (
                <LoaderCircleIcon
                    aria-hidden
                    className="size-3.5 animate-spin"
                />
            ) : null}
            <span
                aria-live="polite"
                className={cn(note.unsolved && 'text-destructive')}
            >
                {note.text}
            </span>
            <span>{note.detail}</span>
            {note.unsolved && isOwner && hasServiceLog(report.service) ? (
                <Link
                    className="underline underline-offset-4"
                    href={`/system/services/${report.service}/log`}
                >
                    See the Service log
                </Link>
            ) : null}
        </p>
    )
}

function ServiceSince({ since, now }: { since: string; now: number }) {
    const duration = formatSince(since, now)
    return (
        <time
            className="text-muted-foreground text-xs tabular-nums"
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
    unavailable: 'outline',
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
    onRetry,
}: {
    homeNetwork: HomeNetworkReach
    relay: boolean
    lastUpdated: string | null
    onRetry: () => void
}) {
    return (
        <Notice
            action={<TryAgain onClick={onRetry} />}
            description={
                lastUpdated
                    ? `These readings are not live: ${lastUpdated}.`
                    : 'Nemu has no readings from this Controller yet.'
            }
            icon={ServerOffIcon}
            title="Can’t reach the Controller"
            tone="warning"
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
    reached: 'reachable from this browser',
    unreached: 'not reachable from this browser',
    unknown: 'unknown from this browser',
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
                variant={reachable === 'unreached' ? 'warning-soft' : 'outline'}
            >
                {label}: {reachabilityLabel[reachable]}
            </Badge>
        </li>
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

function SystemSkeleton() {
    return (
        <div className="flex flex-col gap-6">
            <Skeleton className="h-24" />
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
