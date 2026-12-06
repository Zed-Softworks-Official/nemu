import { useController } from '@nemu/controller'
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
} from '@nemu/controller/system'
import type {
    LoggedService,
    Reading,
    ReadingLevel,
    ServiceReport,
    SystemStatus,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage, isConnected } from '~/lib/connection'

const REFRESH_EVERY_MS = 5_000

const systemClock = () => new Date()

type LastRead = { status: SystemStatus; readAt: Date }

const homeNetworkLabel = {
    reached: 'This phone reaches the Home network.',
    unreached: 'This phone is not on the Home network.',
    unknown: 'This phone can’t tell whether it is on the Home network.',
} as const

/**
 * The Controller's own health, read-only and the same for every Membership
 * (amended ADR-0006). Trends, diagnostics, and actions stay on the dashboard
 * (ADR-0029). Polls while `active`; past readings stay greyed out once the
 * Controller stops answering. With `onOpenServiceLog`, each service that
 * runs as a process opens its Service log when tapped.
 */
export function SystemStatusView({
    active = true,
    refreshEveryMs = REFRESH_EVERY_MS,
    now = systemClock,
    onOpenServiceLog,
}: {
    active?: boolean
    refreshEveryMs?: number
    now?: () => Date
    onOpenServiceLog?: (service: LoggedService) => void
}) {
    const { status, unreachable, getSystemStatus } = useController()
    const connected = isConnected(status)
    const polling = active && connected
    const [last, setLast] = useState<LastRead | null>(null)
    const [failure, setFailure] = useState<string | null>(null)
    const [tick, setTick] = useState(0)

    useEffect(() => {
        if (!active) return
        const timer = setInterval(
            () => setTick((value) => value + 1),
            refreshEveryMs
        )
        return () => clearInterval(timer)
    }, [active, refreshEveryMs])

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
                        {homeNetworkLabel[unreachable.homeNetwork]}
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
                <Readings
                    at={at}
                    last={last}
                    onOpenServiceLog={onOpenServiceLog}
                    stale={stale}
                />
            )}
        </ScrollView>
    )
}

function Readings({
    last,
    stale,
    at,
    onOpenServiceLog,
}: {
    last: LastRead
    stale: boolean
    at: Date
    onOpenServiceLog?: (service: LoggedService) => void
}) {
    const { identity, host, storage, services } = last.status
    const clock = trustworthyTimeFact(last.status.trustworthyTime)
    const replaced = replacedNotice(last.status.replaced)
    return (
        <View className={cn('gap-6', stale && 'opacity-60')}>
            {replaced ? (
                <Text className="text-destructive text-sm">{replaced}</Text>
            ) : null}
            {stale ? (
                <Text className="text-muted-foreground text-sm">
                    Last updated{' '}
                    {formatReadingAge(last.readAt.getTime(), at.getTime())}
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
                        onOpenServiceLog={onOpenServiceLog}
                        report={report}
                        stale={stale}
                    />
                ))}
            </Section>
            <Section title="Controller">
                <Row
                    label="Platform version"
                    value={identity.platformVersion ?? 'Unavailable'}
                />
                <Row
                    label="Release channel"
                    value={
                        identity.releaseChannel
                            ? releaseChannelLabel[identity.releaseChannel]
                            : 'Unavailable'
                    }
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
                    value={identity.hardware?.name ?? 'Unavailable'}
                />
                {clock ? (
                    <Row
                        label="Clock"
                        stale={stale}
                        tone={clock.level}
                        value={clock.value}
                    />
                ) : null}
                {clock?.note ? (
                    <Text className="text-sm text-warning">{clock.note}</Text>
                ) : null}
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
        <Row label={label} stale={stale} tone={reading.level} value={value} />
    )
}

function ServiceRow({
    report,
    at,
    stale,
    onOpenServiceLog,
}: {
    report: ServiceReport
    at: Date
    stale: boolean
    onOpenServiceLog?: (service: LoggedService) => void
}) {
    const label = serviceLabel(report.service)
    const status = serviceStatusLabel[report.status]
    const duration = formatSince(report.since, at.getTime())
    const service = report.service
    const open =
        onOpenServiceLog && hasServiceLog(service)
            ? {
                  hint: `Opens the ${label} log`,
                  onPress: () => onOpenServiceLog(service),
              }
            : undefined
    return (
        <Row
            label={label}
            open={open}
            stale={stale}
            tone={report.level}
            value={`${status} for ${duration}`}
        />
    )
}

const TONE_TEXT: Record<ReadingLevel, string> = {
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
    open,
}: {
    label: string
    value: string
    tone?: ReadingLevel
    stale?: boolean
    open?: { hint: string; onPress: () => void }
}) {
    const qualifiers = [
        tone === 'warning' || tone === 'critical' ? tone : null,
        stale ? 'last known' : null,
    ].filter((qualifier) => qualifier !== null)
    const spoken = [`${label}: ${value}`, ...qualifiers].join(', ')
    const Container = open ? Pressable : View
    return (
        <Container
            accessibilityHint={open?.hint}
            accessibilityLabel={spoken}
            accessibilityRole={open ? 'button' : undefined}
            accessible
            className={cn(
                'flex-row justify-between gap-4',
                open && '-mx-2 rounded-sm px-2 py-1 active:bg-muted'
            )}
            onPress={open?.onPress}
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
        </Container>
    )
}
