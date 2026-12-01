import { useController } from '@nemu/controller'
import type {
    Reading,
    ServiceReport,
    ServiceStatus,
    SystemStatus,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'

const REFRESH_EVERY_MS = 5_000

type Level = Reading['level']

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
        reading.value === null
            ? 'Unavailable'
            : of && of.value !== null
              ? `${formatValue(reading.value, reading.unit)} of ${formatValue(of.value, of.unit)}`
              : formatValue(reading.value, reading.unit)
    return (
        <Row label={label} level={reading.level} stale={stale} value={value} />
    )
}

const SERVICE_STATUS: Record<ServiceStatus, string> = {
    up: 'Up',
    degraded: 'Degraded',
    down: 'Down',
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
    const since = new Date(report.since)
    const value = Number.isNaN(since.getTime())
        ? SERVICE_STATUS[report.status]
        : `${SERVICE_STATUS[report.status]} for ${formatDuration((at.getTime() - since.getTime()) / 1000)}`
    return (
        <Row
            label={serviceLabel(report.service)}
            level={report.level}
            stale={stale}
            value={value}
        />
    )
}

const LEVEL_TONE: Record<Level, string> = {
    ok: 'text-foreground',
    warning: 'text-warning',
    critical: 'text-destructive',
    unavailable: 'text-muted-foreground',
}

function Row({
    label,
    value,
    level = 'ok',
    stale = false,
}: {
    label: string
    value: string
    level?: Level
    stale?: boolean
}) {
    const qualifiers = [
        level === 'warning' || level === 'critical' ? level : null,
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
                    stale ? 'text-muted-foreground' : LEVEL_TONE[level]
                )}
                testID={`${label} value`}
            >
                {value}
            </Text>
        </View>
    )
}

const SERVICE_LABELS: Record<string, string> = {
    core: 'Core',
    postgresql: 'PostgreSQL',
    mqttBroker: 'MQTT broker',
    zigbee: 'Zigbee',
    matter: 'Matter adapter',
    wifi: 'Wi-Fi adapter',
    updater: 'Updater',
    relayLink: 'Relay link',
    convexLink: 'Convex link',
}

/** A service this app doesn't know yet still shows, under its own name. */
function serviceLabel(service: string): string {
    const known = SERVICE_LABELS[service]
    if (known) return known
    const words = service.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

function channelLabel(channel: string | null): string {
    if (channel === null) return 'Unknown'
    return channel.charAt(0).toUpperCase() + channel.slice(1)
}

function formatValue(value: number, unit: Reading['unit']): string {
    switch (unit) {
        case 'percent':
            return `${round1(value)}%`
        case 'celsius':
            return `${round1(value)} °C`
        case 'bytes':
            return formatBytes(value)
        case 'seconds':
            return formatDuration(value)
        default: {
            const _exhaustive: never = unit
            return String(_exhaustive)
        }
    }
}

function round1(value: number): string {
    return (Math.round(value * 10) / 10).toString()
}

function formatBytes(bytes: number): string {
    if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
    if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`
    if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`
    return `${Math.round(bytes)} B`
}

function formatDuration(seconds: number): string {
    const minutes = Math.floor(seconds / 60)
    if (minutes < 1) return 'under a minute'
    const hours = Math.floor(minutes / 60)
    if (hours < 1) return `${minutes} min`
    const days = Math.floor(hours / 24)
    if (days < 1) return `${hours} h ${minutes % 60} min`
    return `${days} d ${hours % 24} h`
}

function formatAgo(readAt: Date, at: Date): string {
    const seconds = (at.getTime() - readAt.getTime()) / 1000
    return seconds < 60 ? 'just now' : `${formatDuration(seconds)} ago`
}
