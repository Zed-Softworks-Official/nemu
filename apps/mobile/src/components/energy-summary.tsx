import { useController } from '@nemu/controller'
import {
    type EnergySummary,
    formatEnergy,
    formatPower,
    liveDesignatedPower,
    livePowerFlowLabel,
    loadTodayEnergy,
    type TodayEnergy,
} from '@nemu/controller/energy'
import type { HomeMeterDesignation } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { TriangleAlert, Zap } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, ScrollView, View } from 'react-native'

import { ConnectionBanner } from '~/components/control-surface'
import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

type Loaded<T> =
    | { status: 'loaded'; value: T; stale?: boolean }
    | { status: 'failed' }

const REFRESH_EVERY_MS = 60_000

const systemNow = () => new Date()

function untilNextDay(now: Date): number {
    const next = new Date(now)
    next.setHours(24, 0, 0, 0)
    return next.getTime() - now.getTime()
}

function keepLoaded<T>(previous: Loaded<T> | undefined): Loaded<T> {
    return previous?.status === 'loaded'
        ? { ...previous, stale: true }
        : { status: 'failed' }
}

export function EnergySummaryView({
    refreshEveryMs = REFRESH_EVERY_MS,
    now = systemNow,
}: {
    refreshEveryMs?: number
    now?: () => Date
} = {}) {
    const { live, capabilities, capabilitiesCurrent } = useHomeControl()
    const { getHomeMeterDesignation, queryHistory } = useController()
    const [meter, setMeter] = useState<
        Loaded<HomeMeterDesignation | null> | undefined
    >(undefined)
    const [today, setToday] = useState<Loaded<TodayEnergy> | undefined>(
        undefined
    )
    const [attempt, setAttempt] = useState(0)
    const [refresh, setRefresh] = useState(0)
    const [day, setDay] = useState(0)

    useEffect(() => {
        if (!live) return
        const timer = setInterval(
            () => setRefresh((value) => value + 1),
            refreshEveryMs
        )
        return () => clearInterval(timer)
    }, [live, refreshEveryMs])

    useEffect(() => {
        if (!live) return
        const timer = setTimeout(() => {
            setToday(undefined)
            setDay((value) => value + 1)
        }, untilNextDay(now()) + 1)
        return () => clearTimeout(timer)
    }, [day, live, now])

    useEffect(() => {
        if (!live) return
        let cancelled = false
        void (async () => {
            let designation: HomeMeterDesignation | null
            try {
                designation = await getHomeMeterDesignation()
            } catch {
                if (!cancelled) setMeter(keepLoaded)
                return
            }
            if (cancelled) return
            setMeter({ status: 'loaded', value: designation })
            if (designation === null) {
                setToday(undefined)
                return
            }
            try {
                const value = await loadTodayEnergy({
                    designation,
                    queryHistory,
                    now: now(),
                })
                if (!cancelled) setToday({ status: 'loaded', value })
            } catch {
                if (!cancelled) setToday(keepLoaded)
            }
        })()
        return () => {
            cancelled = true
        }
    }, [
        attempt,
        refresh,
        day,
        getHomeMeterDesignation,
        live,
        now,
        queryHistory,
    ])

    const retry = () => setAttempt((value) => value + 1)
    const designation = meter?.status === 'loaded' ? meter.value : undefined
    const refreshFailed = [meter, today].some(
        (read) => read?.status === 'loaded' && read.stale === true
    )

    return (
        <ScrollView contentContainerClassName="gap-4 pb-8">
            <ConnectionBanner />
            {meter === undefined ? (
                live ? (
                    <ActivityIndicator color={colors.primary} />
                ) : (
                    <Text className="text-muted-foreground text-sm">
                        Energy appears when this phone reaches the Controller.
                    </Text>
                )
            ) : null}
            {meter?.status === 'failed' && designation === undefined ? (
                <View accessibilityRole="alert">
                    <Empty
                        description="No figure is shown rather than a guess."
                        icon={TriangleAlert}
                        title="Couldn’t load the Home meter"
                    >
                        {live ? <Retry onPress={retry} /> : null}
                    </Empty>
                </View>
            ) : null}
            {designation === null ? (
                <Empty
                    description="An Owner can set one on the dashboard."
                    icon={Zap}
                    title="No Home meter is set"
                />
            ) : null}
            {designation ? (
                <>
                    <Card className="gap-6">
                        <PowerFigure
                            current={capabilitiesCurrent}
                            reading={liveDesignatedPower(
                                capabilities,
                                designation.powerCapabilityId
                            )}
                            reported={designation.powerCapabilityId !== null}
                        />
                        {today === undefined && live && !refreshFailed ? (
                            <ActivityIndicator color={colors.primary} />
                        ) : null}
                        {today?.status === 'loaded' && live && refreshFailed ? (
                            <Notice
                                description="These are the last known figures for today."
                                title="Couldn’t refresh today’s energy"
                                tone="destructive"
                            >
                                <Retry onPress={retry} />
                            </Notice>
                        ) : null}
                        {today?.status === 'failed' ||
                        (today === undefined && live && refreshFailed) ? (
                            <Notice
                                description="No figure is shown rather than a guess."
                                title="Couldn’t load today’s energy"
                                tone="destructive"
                            >
                                {live ? <Retry onPress={retry} /> : null}
                            </Notice>
                        ) : null}
                        {today?.status === 'loaded' ? (
                            <>
                                <TodayFigure
                                    current={live && !refreshFailed}
                                    label="Imported today"
                                    summary={today.value.imported}
                                />
                                <TodayFigure
                                    current={live && !refreshFailed}
                                    label="Exported today"
                                    summary={today.value.exported}
                                />
                            </>
                        ) : null}
                    </Card>
                    <Text className="text-muted-foreground text-xs leading-relaxed">
                        Today runs from midnight, the same as on the dashboard.
                        Detailed History is on the dashboard.
                    </Text>
                </>
            ) : null}
        </ScrollView>
    )
}

function PowerFigure({
    reading,
    reported,
    current,
}: {
    reading: ReturnType<typeof liveDesignatedPower>
    reported: boolean
    current: boolean
}) {
    return (
        <Figure
            label="Current Home power"
            stale={!current}
            status={
                !reported
                    ? undefined
                    : reading && !current
                      ? 'Last known'
                      : reading
                        ? livePowerFlowLabel(reading.flow)
                        : 'Unavailable'
            }
            value={
                !reported
                    ? 'Not reported'
                    : reading
                      ? formatPower(reading.watts)
                      : 'Unknown'
            }
        >
            {reported ? null : (
                <Note>This Home meter does not report power.</Note>
            )}
        </Figure>
    )
}

function TodayFigure({
    label,
    summary,
    current,
}: {
    label: string
    summary: EnergySummary | null
    current: boolean
}) {
    if (summary === null) {
        return (
            <Figure label={label} value="Not reported">
                <Note>This Home meter does not report it.</Note>
            </Figure>
        )
    }
    return (
        <Figure
            label={label}
            stale={!current}
            status={
                current
                    ? summary.kind === 'measured'
                        ? 'Measured'
                        : 'Estimated'
                    : 'Last known'
            }
            value={
                summary.quantityKwh === null
                    ? 'Unknown'
                    : formatEnergy(summary.quantityKwh)
            }
        >
            {summary.coverageComplete ? null : (
                <Note>
                    {summary.coverageLabel === 'Unknown'
                        ? 'Incomplete: History coverage for today is unknown. Missing periods are not counted.'
                        : `Incomplete: History covers ${summary.coverageLabel} of today. Missing periods are not counted.`}
                </Note>
            )}
        </Figure>
    )
}

function Figure({
    label,
    value,
    status,
    stale = false,
    children,
}: {
    label: string
    value: string
    status?: string
    stale?: boolean
    children?: React.ReactNode
}) {
    return (
        <View accessibilityLabel={label} className="gap-1">
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 text-muted-foreground text-sm">
                    {label}
                </Text>
                {status ? (
                    <Text className="text-muted-foreground text-xs">
                        {status}
                    </Text>
                ) : null}
            </View>
            <Text
                className={cn(
                    'font-medium text-2xl tabular-nums tracking-tight',
                    stale && 'text-muted-foreground'
                )}
            >
                {value}
            </Text>
            {children}
        </View>
    )
}

function Note({ children }: { children: React.ReactNode }) {
    return (
        <Text className="text-muted-foreground text-sm leading-relaxed">
            {children}
        </Text>
    )
}

function Retry({ onPress }: { onPress: () => void }) {
    return <Button onPress={onPress} title="Try again" variant="outline" />
}
