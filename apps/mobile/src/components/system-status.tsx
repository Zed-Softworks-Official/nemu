import { useController } from '@nemu/controller'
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
    LoggedService,
    Reading,
    ReadingLevel,
    ServiceReport,
    SystemStatus,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { ServerOff, TriangleAlert } from 'lucide-react-native'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
    AccessibilityInfo,
    ActivityIndicator,
    Platform,
    Pressable,
    ScrollView,
    View,
} from 'react-native'

import { useMembershipRole } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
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

export function SystemStatusView({
    active = true,
    refreshEveryMs = REFRESH_EVERY_MS,
    now = systemClock,
    onOpenServiceLog,
}: {
    active?: boolean
    refreshEveryMs?: number
    now?: () => Date
    onOpenServiceLog: (service: LoggedService) => void
}) {
    const { status, unreachable, getSystemStatus, reprobe } = useController()
    const connected = isConnected(status)
    const polling = active && connected
    const [last, setLast] = useState<LastRead | null>(null)
    const [failure, setFailure] = useState<string | null>(null)
    const [tick, setTick] = useState(0)
    const reads = useRef({ issued: 0, settled: 0 })

    useEffect(() => {
        if (!active) return
        const timer = setInterval(
            () => setTick((value) => value + 1),
            refreshEveryMs
        )
        return () => clearInterval(timer)
    }, [active, refreshEveryMs])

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
            setLast({ status: next, readAt: now() })
            setFailure(null)
        } catch (cause) {
            if (!settle()) return
            setFailure(errorMessage(cause, 'The Controller gave no reason.'))
        }
    }, [getSystemStatus, now])

    useEffect(() => {
        if (polling) void read()
    }, [polling, read, tick])

    useEffect(() => {
        if (!polling) return
        const { current } = reads
        return () => {
            current.settled = current.issued
        }
    }, [polling, read])

    const stale = !connected || failure !== null
    const at = now()

    return (
        <ScrollView contentContainerClassName="gap-6 pb-8">
            {unreachable ? (
                <Notice
                    description={`${homeNetworkLabel[unreachable.homeNetwork]} ${
                        unreachable.relay
                            ? 'This phone reaches the Relay.'
                            : 'This phone can’t reach the Relay.'
                    }`}
                    icon={ServerOff}
                    title="Can’t reach the Controller"
                    tone="warning"
                >
                    <Button
                        onPress={() => void reprobe()}
                        title="Try again"
                        variant="outline"
                    />
                </Notice>
            ) : null}
            {failure && last && !unreachable ? (
                <Notice
                    description={failure}
                    title="Couldn’t refresh the System status"
                    tone="destructive"
                >
                    <Button
                        onPress={() => void read()}
                        title="Try again"
                        variant="outline"
                    />
                </Notice>
            ) : null}
            {last === null ? (
                connected && failure ? (
                    <View accessibilityRole="alert">
                        <Empty
                            description={failure}
                            icon={TriangleAlert}
                            title="Couldn’t load the System status"
                        >
                            <Button
                                onPress={() => {
                                    setFailure(null)
                                    void read()
                                }}
                                title="Try again"
                                variant="outline"
                            />
                        </Empty>
                    </View>
                ) : connected ? (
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
                    onRestartAsked={read}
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
    onRestartAsked,
}: {
    last: LastRead
    stale: boolean
    at: Date
    onOpenServiceLog: (service: LoggedService) => void
    onRestartAsked: () => Promise<void>
}) {
    const isOwner = useMembershipRole() === 'owner'
    const { identity, host, storage, services } = last.status
    const clock = trustworthyTimeFact(last.status.trustworthyTime)
    const replaced = replacedNotice(last.status.replaced)
    return (
        <View className="gap-6">
            {replaced ? <Notice title={replaced} tone="destructive" /> : null}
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
                    label="Memory"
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
                        isOwner={isOwner}
                        key={report.service}
                        note={zigbeeCoordinatorNote(
                            report,
                            last.status.zigbeeCoordinator
                        )}
                        now={at}
                        onOpenServiceLog={onOpenServiceLog}
                        onRestartAsked={onRestartAsked}
                        report={report}
                        stale={stale}
                    />
                ))}
            </Section>
            <Section title="Controller">
                <Row
                    label="Platform version"
                    mono={Boolean(identity.platformVersion)}
                    stale={stale}
                    value={identity.platformVersion ?? 'Unavailable'}
                />
                <Row
                    label="Release channel"
                    stale={stale}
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
                <Row label="Controller ID" mono value={identity.controllerId} />
                <Row
                    label="Hardware"
                    stale={stale}
                    value={identity.hardware?.name ?? 'Unavailable'}
                />
                <Row
                    label="Clock"
                    stale={stale}
                    tone={clock.level}
                    value={clock.value}
                />
                {clock.note ? (
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        {clock.note}
                    </Text>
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
            <Text accessibilityRole="header" className="font-medium text-lg">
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
    const flagged = reading.level === 'warning' || reading.level === 'critical'
    return (
        <Row
            label={label}
            level={flagged ? levelLabel[reading.level] : undefined}
            stale={stale}
            tone={reading.level}
            value={value}
        />
    )
}

function ServiceRow({
    report,
    note,
    at,
    now,
    isOwner,
    stale,
    onOpenServiceLog,
    onRestartAsked,
}: {
    report: ServiceReport
    note: string | null
    at: Date
    now: Date
    isOwner: boolean
    stale: boolean
    onOpenServiceLog: (service: LoggedService) => void
    onRestartAsked: () => Promise<void>
}) {
    const { restartService } = useController()
    const [asking, setAsking] = useState(false)
    const [refusal, setRefusal] = useState<ServiceRestartRefusal | null>(null)
    const label = serviceLabel(report.service)
    const status = serviceStatusLabel[report.status]
    const duration = formatSince(report.since, at.getTime())
    const service = report.service
    const open =
        isOwner && hasServiceLog(service)
            ? {
                  hint: `Opens the ${label} log`,
                  onPress: () => onOpenServiceLog(service),
              }
            : undefined

    async function restart() {
        setAsking(true)
        setRefusal(null)
        try {
            await restartService(service)
        } catch (cause) {
            setRefusal(serviceRestartRefusal(cause))
        }
        await onRestartAsked()
        setAsking(false)
    }

    return (
        <View className="gap-2">
            <Row
                label={label}
                open={open}
                stale={stale}
                tall={isOwner}
                tone={report.level}
                value={`${status} for ${duration}`}
            />
            {note ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {note}
                </Text>
            ) : null}
            <LatestRestart at={now} onOpenLog={open?.onPress} report={report} />
            {refusal && report.status === 'down' ? (
                <Refusal label={label} refusal={refusal} />
            ) : null}
            {offersServiceRestart(report, { isOwner, stale }) ? (
                <RestartAction
                    asking={asking}
                    onConfirm={() => void restart()}
                    service={service}
                />
            ) : null}
        </View>
    )
}

function LatestRestart({
    report,
    at,
    onOpenLog,
}: {
    report: ServiceReport
    at: Date
    onOpenLog?: () => void
}) {
    const label = serviceLabel(report.service)
    const note = serviceRestartNote(report, at.getTime())
    const progress = note && `${label}: ${note.text}`
    const announced = useRef(progress)
    useEffect(() => {
        if (progress === announced.current) return
        announced.current = progress
        if (progress) AccessibilityInfo.announceForAccessibility(progress)
    }, [progress])
    if (note === null) return null
    return (
        <View className="flex-row flex-wrap items-center gap-x-2">
            <View
                accessibilityLabel={`${label}: ${note.text}, ${note.detail}`}
                accessible
                className="shrink flex-row flex-wrap items-center gap-x-2"
            >
                {note.kind === 'running' ? (
                    <ActivityIndicator color={colors.primary} size="small" />
                ) : null}
                <Text
                    className={cn(
                        'text-xs',
                        note.unsolved
                            ? 'text-destructive'
                            : 'text-muted-foreground'
                    )}
                >
                    {note.text}
                </Text>
                <Text className="text-muted-foreground text-xs">
                    {note.detail}
                </Text>
            </View>
            {note.unsolved && onOpenLog ? (
                <Pressable
                    accessibilityLabel={`See the Service log for ${label}`}
                    accessibilityRole="link"
                    className="min-h-12 justify-center"
                    onPress={onOpenLog}
                >
                    <Text className="text-muted-foreground text-xs underline">
                        See the Service log
                    </Text>
                </Pressable>
            ) : null}
        </View>
    )
}

function Refusal({
    label,
    refusal,
}: {
    label: string
    refusal: ServiceRestartRefusal
}) {
    useEffect(() => {
        if (Platform.OS === 'android') return
        AccessibilityInfo.announceForAccessibility(
            `${label}: ${refusal.message}`
        )
    }, [label, refusal])
    return (
        <Notice
            announce={false}
            description={refusal.message}
            title={`Couldn’t restart ${label}`}
            tone="destructive"
        >
            {refusal.command ? (
                <Text
                    className="self-start rounded-sm bg-muted px-2 py-1 font-mono text-foreground text-xs"
                    selectable
                >
                    {refusal.command}
                </Text>
            ) : null}
        </Notice>
    )
}

function RestartAction({
    service,
    asking,
    onConfirm,
}: {
    service: string
    asking: boolean
    onConfirm: () => void
}) {
    const [confirming, setConfirming] = useState(false)
    const { title, body, action } = serviceRestartConfirmation(service)
    const accessibilityLabel = `Restart ${serviceLabel(service)}`
    if (!confirming) {
        return (
            <View className="flex-row">
                <Button
                    accessibilityLabel={accessibilityLabel}
                    busy={asking}
                    disabled={asking}
                    onPress={() => setConfirming(true)}
                    title={asking ? 'Starting…' : action}
                    variant="outline"
                />
            </View>
        )
    }
    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text className="font-medium text-foreground text-sm">
                    {title}
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {body}
                </Text>
            </View>
            <View className="flex-row gap-2">
                <Button
                    accessibilityLabel={accessibilityLabel}
                    onPress={() => {
                        setConfirming(false)
                        onConfirm()
                    }}
                    title={action}
                />
                <Button
                    onPress={() => setConfirming(false)}
                    title="Cancel"
                    variant="ghost"
                />
            </View>
        </View>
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
    level,
    stale = false,
    mono = false,
    tall = false,
    open,
}: {
    label: string
    value: string
    tone?: ReadingLevel
    level?: string
    stale?: boolean
    mono?: boolean
    tall?: boolean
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
                'flex-row items-center justify-between gap-4',
                tall && 'min-h-12',
                open && '-mx-2 rounded-sm px-2 active:bg-muted'
            )}
            onPress={open?.onPress}
        >
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <Text
                className={cn(
                    'shrink text-right text-sm tabular-nums',
                    mono && 'font-mono',
                    stale ? TONE_TEXT.unavailable : TONE_TEXT[tone]
                )}
                testID={`${label} value`}
            >
                {level ? `${value} · ${level}` : value}
            </Text>
        </Container>
    )
}
