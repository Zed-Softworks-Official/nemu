import { type ServiceLogTail, useController } from '@nemu/controller'
import {
    SERVICE_LOG_MAX_LINES,
    type ServiceLogFailure,
    type ServiceLogPause,
    serviceLabel,
    serviceLogFailureCopy,
    serviceLogFailureOf,
    serviceLogPauseCopy,
    serviceLogTruncatedCopy,
} from '@nemu/controller/system'
import type {
    LoggedService,
    ServiceLogSnapshot,
    ServiceLogTailEndReason,
} from '@nemu/protocol'
import {
    CircleStop,
    House,
    Lock,
    Logs,
    type LucideIcon,
    RefreshCw,
    Scissors,
    TimerOff,
    WifiOff,
} from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import {
    ActivityIndicator,
    ScrollView,
    type ScrollViewInstance,
    View,
} from 'react-native'

import { ConnectionNotice } from '~/components/connection-notice'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'

const FOLLOW_SLACK_PX = 48

type Start = 'tailing' | 'relaySnapshot'

type Feed = Start | ServiceLogTailEndReason

type Read =
    | { kind: 'reading' }
    | { kind: 'failed'; failure: ServiceLogFailure }
    | { kind: 'shown'; lines: string[]; truncated: boolean; feed: Feed }

function shown(snapshot: ServiceLogSnapshot, feed: Feed): Read {
    return {
        kind: 'shown',
        lines: snapshot.lines.slice(-SERVICE_LOG_MAX_LINES),
        truncated: snapshot.truncated,
        feed,
    }
}

export function ServiceLogSheet({
    service,
    onClose,
}: {
    service: LoggedService
    onClose: () => void
}) {
    const { status, connection, getServiceLog } = useController()
    const connected = isConnected(status)
    const [start, setStart] = useState<Start | null>(null)
    const [read, setRead] = useState<Read>({ kind: 'reading' })
    const label = serviceLabel(service)

    useEffect(() => {
        if (start !== null) return
        if (status.mode === 'relay') setStart('relaySnapshot')
        if (status.mode === 'lan') setStart('tailing')
    }, [start, status.mode])

    useEffect(() => {
        if (start === null) return
        let current = true
        let tail: ServiceLogTail | null = null
        const fail = (error: unknown) => {
            if (current)
                setRead({ kind: 'failed', failure: serviceLogFailureOf(error) })
        }
        if (start !== 'tailing') {
            getServiceLog({ service }).then((snapshot) => {
                if (current) setRead(shown(snapshot, start))
            }, fail)
        } else {
            const early: { lines: string[]; end: Feed } = {
                lines: [],
                end: 'tailing',
            }
            let showing = false
            connection
                .tailServiceLog(
                    { service },
                    {
                        onLine: (line) => {
                            if (!current) return
                            if (!showing) {
                                early.lines.push(line)
                                return
                            }
                            setRead((last) =>
                                last.kind === 'shown' && last.feed === 'tailing'
                                    ? {
                                          ...last,
                                          lines: [...last.lines, line].slice(
                                              -SERVICE_LOG_MAX_LINES
                                          ),
                                      }
                                    : last
                            )
                        },
                        onEnd: (reason) => {
                            if (!current) return
                            if (!showing) {
                                early.end = reason
                                return
                            }
                            setRead((last) =>
                                last.kind === 'shown'
                                    ? { ...last, feed: reason }
                                    : last
                            )
                        },
                    }
                )
                .then((started) => {
                    if (!current) {
                        started.close()
                        return
                    }
                    tail = started
                    showing = true
                    setRead(
                        shown(
                            {
                                ...started.snapshot,
                                lines: [
                                    ...started.snapshot.lines,
                                    ...early.lines,
                                ],
                            },
                            early.end
                        )
                    )
                }, fail)
        }
        return () => {
            current = false
            tail?.close()
        }
    }, [connection, getServiceLog, service, start])

    const again = () => {
        setRead({ kind: 'reading' })
        setStart(null)
    }

    return (
        <>
            <View className="gap-4 p-6 pb-4" collapsable={false}>
                <View className="flex-row items-start justify-between gap-3">
                    <View className="min-w-0 flex-1 gap-1">
                        <Text
                            accessibilityRole="header"
                            className="font-medium text-foreground text-xl"
                        >
                            {`${label} log`}
                        </Text>
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            Redacted output from this service, read from your
                            Controller.
                        </Text>
                    </View>
                    <Button onPress={onClose} title="Done" variant="ghost" />
                </View>
                {read.kind === 'failed' ? (
                    <FailureNotice
                        failure={read.failure}
                        label={label}
                        onRetry={again}
                    />
                ) : read.kind === 'shown' ? (
                    <>
                        <FeedNotice feed={read.feed} onRestart={again} />
                        {read.truncated ? <TruncatedNotice /> : null}
                        {read.lines.length === 0 ? (
                            <Empty
                                description={
                                    read.feed === 'tailing'
                                        ? 'New lines appear here as the service writes them.'
                                        : 'This service has written nothing to its log.'
                                }
                                icon={Logs}
                                title="No lines yet"
                            />
                        ) : null}
                    </>
                ) : connected ? (
                    <ActivityIndicator color={colors.primary} />
                ) : (
                    <ConnectionNotice missing="The latest lines of this log" />
                )}
            </View>
            {read.kind === 'shown' && read.lines.length > 0 ? (
                <Lines lines={read.lines} />
            ) : null}
        </>
    )
}

function Lines({ lines }: { lines: string[] }) {
    const scroll = useRef<ScrollViewInstance>(null)
    const following = useRef(true)
    return (
        <ScrollView
            accessibilityLabel="Log lines"
            className="bg-muted/40"
            contentContainerClassName="gap-1 px-6 pt-3 pb-10"
            onContentSizeChange={() => {
                if (following.current) {
                    scroll.current?.scrollToEnd({ animated: false })
                }
            }}
            onScroll={({ nativeEvent }) => {
                const { contentOffset, contentSize, layoutMeasurement } =
                    nativeEvent
                following.current =
                    contentOffset.y + layoutMeasurement.height >=
                    contentSize.height - FOLLOW_SLACK_PX
            }}
            ref={scroll}
            scrollEventThrottle={100}
        >
            {lines.map((line, index) => (
                <Text
                    className="font-mono text-foreground text-xs"
                    key={index}
                    selectable
                >
                    {line}
                </Text>
            ))}
        </ScrollView>
    )
}

const PAUSE_ICON: Record<ServiceLogPause, LucideIcon> = {
    relaySnapshot: House,
    lanLost: WifiOff,
    idle: TimerOff,
    closed: CircleStop,
}

function FeedNotice({
    feed,
    onRestart,
}: {
    feed: Feed
    onRestart: () => void
}) {
    if (feed === 'tailing') {
        return (
            <Text className="text-muted-foreground text-sm">
                Live: new lines appear as the service writes them.
            </Text>
        )
    }
    const copy = serviceLogPauseCopy(feed, 'phone')
    return (
        <Notice
            description={copy.description}
            icon={PAUSE_ICON[feed]}
            title={copy.title}
            tone={feed === 'relaySnapshot' ? 'neutral' : 'warning'}
        >
            {copy.action ? (
                <Button
                    icon={RefreshCw}
                    onPress={onRestart}
                    title={copy.action}
                    variant="outline"
                />
            ) : null}
        </Notice>
    )
}

function TruncatedNotice() {
    return (
        <Notice
            description={serviceLogTruncatedCopy.description}
            icon={Scissors}
            title={serviceLogTruncatedCopy.title}
            tone="warning"
        />
    )
}

function FailureNotice({
    failure,
    label,
    onRetry,
}: {
    failure: ServiceLogFailure
    label: string
    onRetry: () => void
}) {
    const { title, description, action } = serviceLogFailureCopy(
        failure,
        label,
        'phone'
    )
    if (failure === 'ownerRequired') {
        return <Empty description={description} icon={Lock} title={title} />
    }
    return (
        <Empty
            description={description}
            failed
            icon={failure === 'tailNeedsLan' ? WifiOff : undefined}
            title={title}
        >
            {action ? (
                <Button
                    icon={RefreshCw}
                    onPress={onRetry}
                    title={action}
                    variant="outline"
                />
            ) : null}
        </Empty>
    )
}
