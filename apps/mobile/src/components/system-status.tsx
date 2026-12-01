import { useController } from '@nemu/controller'
import {
    formatDuration,
    formatReading,
    formatSince,
    formatUsage,
    levelLabel,
    type ReadingTone,
    readingTone,
    serviceLabel,
    serviceStatusLabel,
    serviceTone,
} from '@nemu/controller/system'
import type { Reading, ServiceReport, SystemStatus } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'

const REFRESH_EVERY_MS = 5_000

type LastRead = { status: SystemStatus; readAt: Date }

const homeNetworkLabel = {
    true: 'This phone reaches the Home network.',
    false: 'This phone is not on the Home network.',
    unknown: 'This phone can’t tell whether it is on the Home network.',
} as const

/**
 * The Controller's own health, read-only and the same for every Membership
 * (amended ADR-0006). Trends, diagnostics, and actions stay on the dashboard
 * (ADR-0029). Polls while `active`; past readings stay greyed out once the
 * Controller stops answering.
 */
export function SystemStatusView({
    active = true,
    refreshEveryMs = REFRESH_EVERY_MS,
    now = () => new Date(),
}: {
    active?: boolean
    refreshEveryMs?: number
    now?: () => Date
}) {
    const { status, unreachable, getSystemStatus } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const polling = active && connected
    const [last, setLast] = useState<LastRead | null>(null)
    const [failure, setFailure] = useState<string | null>(null)
    const [tick, setTick] = useState(0)

    useEffect(() => {
        if (!polling) return
        const timer = setInterval(
            () => setTick((value) => value + 1),
            refreshEveryMs
        )
        return () => clearInterval(timer)
    }, [polling, refreshEveryMs])

    useEffect(() => {
        if (!polling) return
        let current = true
        getSystemStatus().then(
            (read) => {
                if (!current) return
                setLast({ status: read, readAt: now() })
                setFailure(null)
            },
            (cause: unknown) => {
                if (!current) return
                setFailure(
                    errorMessage(cause, 'Could not read the System status')
                )
            }
        )
        return () => {
            current = false
        }
    }, [getSystemStatus, now, polling, tick])

    const stale = !connected || failure !== null
    const at = now()

    return (
        <ScrollView contentContainerClassName="gap-6 pb-8">
            {unreachable ? (
                <View
                    accessibilityRole="alert"
                    className="gap-1 rounded-sm border border-warning/40 bg-warning/10 p-4"
                >
                    <Text className="font-medium text-foreground">
                        Controller unreachable
                    </Text>
                    <Text className="text-muted-foreground text-sm">
                        {homeNetworkLabel[`${unreachable.homeNetwork}`]}
                    </Text>
                    <Text className="text-muted-foreground text-sm">
                        {unreachable.relay
                            ? 'This phone reaches the Relay.'
                            : 'This phone cannot reach the Relay.'}
                    </Text>
                </View>
            ) : null}
            {failure ? (
                <Text accessibilityRole="alert" className="text-sm">
                    {failure}
                </Text>
            ) : null}
            {last === null ? (
                connected ? (
                    <ActivityIndicator color={colors.primary} />
                ) : (
                    <Text className="text-muted-foreground text-sm">
                        Readings appear when this phone reaches the Controller.
                    </Text>
                )
            ) : (
                <Readings at={at} last={last} stale={stale} />
            )}
        </ScrollView>
    )
}

function Readings({
    last,
    stale,
    at,
}: {
    last: LastRead
    stale: boolean
    at: Date
}) {
    const { identity, host, storage, services } = last.status
    return (
        <View className={cn('gap-6', stale && 'opacity-60')}>
            {stale ? (
                <Text className="text-muted-foreground text-sm">
                    Last updated {formatAgo(last.readAt, at)}
                </Text>
            ) : null}
            <Section title="Host">
                <ReadingRow label="CPU" reading={host.cpu} stale={stale} />
                <ReadingRow
                    label="CPU temperature"
                    reading={host.cpuTemperature}
                    stale={stale}
                />
                <ReadingRow
                    label="RAM"
                    of={host.memoryTotal}
                    reading={host.memoryUsed}
                    stale={stale}
                />
            </Section>
            <Section title="Storage">
                <ReadingRow
                    label="Disk"
                    of={storage.diskTotal}
                    reading={storage.diskUsed}
                    stale={stale}
                />
                <ReadingRow
                    label="Disk free"
                    reading={storage.diskFree}
                    stale={stale}
                />
                <ReadingRow
                    label="Database"
                    reading={storage.databaseSize}
                    stale={stale}
                />
                <ReadingRow
                    label="History"
                    of={storage.historyBudget}
                    reading={storage.historyUsage}
                    stale={stale}
                />
                <ReadingRow
                    label="Free-space floor"
                    reading={storage.freeSpaceFloor}
                    stale={stale}
                />
            </Section>
            <Section title="Services">
                {services.map((report) => (
                    <ServiceRow
                        at={last.readAt}
                        key={report.service}
                        report={report}
                        stale={stale}
                    />
                ))}
            </Section>
            <Section title="Controller">
                <Row
                    label="Platform version"
                    value={identity.platformVersion ?? 'Unknown'}
                />
                <Row
                    label="Release channel"
                    value={channelLabel(identity.releaseChannel)}
                />
                <ReadingRow
                    label="Core uptime"
                    reading={identity.coreUptime}
                    stale={stale}
                />
                <ReadingRow
                    label="Host uptime"
                    reading={identity.hostUptime}
                    stale={stale}
                />
                <Row label="Controller ID" value={identity.controllerId} />
                <Row
                    label="Hardware"
                    value={identity.hardware?.name ?? 'Unknown'}
                />
            </Section>
        </View>
    )
}

function Section({
    title,
    children,
}: {
    title: string
    children: React.ReactNode
}) {
    return (
        <View className="gap-2">
            <Text className="font-semibold text-foreground text-lg">
                {title}
            </Text>
            {children}
        </View>
    )
}

function ReadingRow({
    label,
    reading,
    of,
    stale,
}: {
    label: string
    reading: Reading
    of?: Reading
    stale: boolean
}) {
    const value =
        (of ? formatUsage(reading, of) : formatReading(reading)) ??
        levelLabel.unavailable
    return (
        <Row
            label={label}
            stale={stale}
            tone={readingTone(reading)}
            value={value}
        />
    )
}

function ServiceRow({
    report,
    at,
    stale,
}: {
    report: ServiceReport
    at: Date
    stale: boolean
}) {
    const status = serviceStatusLabel[report.status]
    const duration = formatSince(report.since, at.getTime())
    return (
        <Row
            label={serviceLabel(report.service)}
            stale={stale}
            tone={serviceTone(report)}
            value={duration === null ? status : `${status} for ${duration}`}
        />
    )
}

const TONE_TEXT: Record<ReadingTone, string> = {
    ok: 'text-foreground',
    warning: 'text-warning',
    critical: 'text-destructive',
    unavailable: 'text-muted-foreground',
}

function Row({
    label,
    value,
    tone = 'ok',
    stale = false,
}: {
    label: string
    value: string
    tone?: ReadingTone
    stale?: boolean
}) {
    const qualifiers = [
        tone === 'warning' || tone === 'critical' ? tone : null,
        stale ? 'last known' : null,
    ].filter((qualifier) => qualifier !== null)
    const spoken = [`${label}: ${value}`, ...qualifiers].join(', ')
    return (
        <View
            accessibilityLabel={spoken}
            accessible
            className="flex-row justify-between gap-4"
        >
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <Text
                className={cn(
                    'shrink text-right text-sm',
                    stale ? TONE_TEXT.unavailable : TONE_TEXT[tone]
                )}
                testID={`${label} value`}
            >
                {value}
            </Text>
        </View>
    )
}

function channelLabel(channel: string | null): string {
    if (channel === null) return 'Unknown'
    return channel.charAt(0).toUpperCase() + channel.slice(1)
}

function formatAgo(readAt: Date, at: Date): string {
    const seconds = (at.getTime() - readAt.getTime()) / 1000
    return seconds < 60 ? 'just now' : `${formatDuration(seconds)} ago`
}
