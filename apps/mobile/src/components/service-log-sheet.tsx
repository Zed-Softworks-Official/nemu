import { type ServiceLogTail, useController } from '@nemu/controller'
import {
    SERVICE_LOG_MAX_LINES,
    type ServiceLogFailure,
    serviceLabel,
    serviceLogFailureOf,
} from '@nemu/controller/system'
import type {
    LoggedService,
    ServiceLogSnapshot,
    ServiceLogTailEndReason,
} from '@nemu/protocol'
import {
    CircleStop,
    Home,
    Lock,
    type LucideIcon,
    Scissors,
    Server,
    TimerOff,
    TriangleAlert,
    WifiOff,
} from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import {
    ActivityIndicator,
    ScrollView,
    type ScrollViewInstance,
    View,
} from 'react-native'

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
                                icon={Server}
                                title="No lines yet"
                            />
                        ) : null}
                    </>
                ) : connected || start !== null ? (
                    <ActivityIndicator color={colors.primary} />
                ) : (
                    <Text className="text-muted-foreground text-sm">
                        The log appears when this phone reaches the Controller.
                    </Text>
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

const FEED_COPY: Record<
    Exclude<Feed, 'tailing'>,
    { icon: LucideIcon; title: string; description: string; action: string }
> = {
    relaySnapshot: {
        icon: Home,
        title: 'Live tail needs the Home network',
        description: 'This is a snapshot of the most recent lines.',
        action: 'Refresh',
    },
    lanLost: {
        icon: WifiOff,
        title: 'Live tail needs the Home network',
        description:
            'This phone lost the Home network, so these lines stopped updating.',
        action: 'Try again',
    },
    idle: {
        icon: TimerOff,
        title: 'Live tail stopped after 30 minutes without activity',
        description:
            'Nemu ends a live tail nobody is using, so these lines stopped updating.',
        action: 'Resume live tail',
    },
    closed: {
        icon: CircleStop,
        title: 'Live tail ended',
        description:
            'The Controller ended this tail, so these lines stopped updating.',
        action: 'Resume live tail',
    },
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
    const copy = FEED_COPY[feed]
    return (
        <Notice
            description={copy.description}
            icon={copy.icon}
            title={copy.title}
            tone={feed === 'relaySnapshot' ? 'neutral' : 'warning'}
        >
            <Button onPress={onRestart} title={copy.action} variant="outline" />
        </Notice>
    )
}

function TruncatedNotice() {
    return (
        <Notice
            description="This snapshot hit its size limit, so it holds only the most recent lines."
            icon={Scissors}
            title="Older lines were left out"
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
    const copy = {
        ownerRequired: {
            icon: Lock,
            title: 'Only Owners can read Service logs',
            description:
                'Ask an Owner of this Home to read it, or to check the service for you.',
            retry: false,
        },
        logReaderUnavailable: {
            icon: TriangleAlert,
            title: 'The Log reader can’t be reached',
            description: `Nemu reads every Service log through the Log reader, so this says nothing about ${label} itself. ${label}’s own status is on the System screen.`,
            retry: true,
        },
        tailLimitReached: {
            icon: TriangleAlert,
            title: 'Four live tails are already open',
            description:
                'The Controller runs at most four live tails at once. Close one on another phone or browser, then try again.',
            retry: true,
        },
        tailNeedsLan: {
            icon: WifiOff,
            title: 'Live tail needs the Home network',
            description:
                'This phone left the Home network before the tail started.',
            retry: true,
        },
        unreadable: {
            icon: TriangleAlert,
            title: `Couldn’t read the ${label} log`,
            description: 'The Controller didn’t return this Service log.',
            retry: true,
        },
    }[failure]
    return (
        <View accessibilityRole="alert">
            <Empty
                description={copy.description}
                icon={copy.icon}
                title={copy.title}
            >
                {copy.retry ? (
                    <Button
                        onPress={onRetry}
                        title="Try again"
                        variant="outline"
                    />
                ) : null}
            </Empty>
        </View>
    )
}
