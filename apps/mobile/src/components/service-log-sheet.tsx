import { type ServiceLogTail, useController } from '@nemu/controller'
import { serviceLabel } from '@nemu/controller/system'
import {
    ApiError,
    type LoggedService,
    type ServiceLogSnapshot,
    type ServiceLogTailEndReason,
    serviceLogErrorCode,
} from '@nemu/protocol'
import { useEffect, useRef, useState } from 'react'
import {
    ActivityIndicator,
    ScrollView,
    type ScrollViewInstance,
    View,
} from 'react-native'

import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'

/** The most lines the sheet keeps while tailing; older ones drop off. */
const MAX_LINES = 2_000
/** How close to the last line still counts as following the tail. */
const FOLLOW_SLACK_PX = 48

type Failure =
    | 'ownerRequired'
    | 'logReaderUnavailable'
    | 'tailLimitReached'
    | 'tailNeedsLan'
    | 'unreadable'

/**
 * How the sheet reads, fixed when it starts: a tail, or a snapshot read over
 * Relay or over LAN while the LAN socket reconnects.
 */
type Start = 'tailing' | 'relaySnapshot' | 'lanSnapshot'

/** `tailing` keeps adding lines; an end reason freezes them. */
type Feed = Start | ServiceLogTailEndReason

type Read =
    | { kind: 'reading' }
    | { kind: 'failed'; failure: Failure }
    | { kind: 'shown'; lines: string[]; truncated: boolean; feed: Feed }

function failureOf(error: unknown): Failure {
    if (!(error instanceof ApiError)) return 'unreadable'
    switch (error.code) {
        case serviceLogErrorCode.ownerRequired:
            return 'ownerRequired'
        case serviceLogErrorCode.logReaderUnavailable:
            return 'logReaderUnavailable'
        case serviceLogErrorCode.tailLimitReached:
            return 'tailLimitReached'
        case serviceLogErrorCode.tailNeedsLan:
            return 'tailNeedsLan'
        default:
            return 'unreadable'
    }
}

function shown(snapshot: ServiceLogSnapshot, feed: Feed): Read {
    return {
        kind: 'shown',
        lines: snapshot.lines.slice(-MAX_LINES),
        truncated: snapshot.truncated,
        feed,
    }
}

/**
 * One service's Service log, read-only, for Owners (ADR-0042). On the Home
 * network it live-tails; over Relay, or while the LAN socket reconnects, it
 * shows a snapshot and tails only when the Owner asks again. A tail that ends
 * freezes its lines and says why; it never moves to Relay on its own. The
 * tail ends when the sheet closes.
 */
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
        if (status.mode === 'lan') {
            setStart(status.lanSocket === 'open' ? 'tailing' : 'lanSnapshot')
        }
    }, [start, status.mode, status.lanSocket])

    useEffect(() => {
        if (start === null) return
        let current = true
        let tail: ServiceLogTail | null = null
        const fail = (error: unknown) => {
            if (current) setRead({ kind: 'failed', failure: failureOf(error) })
        }
        if (start !== 'tailing') {
            getServiceLog({ service }).then((snapshot) => {
                if (current) setRead(shown(snapshot, start))
            }, fail)
        } else {
            // Core can send lines, or the end, in the same batch as the
            // start, before this effect sees the tail.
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
                                              -MAX_LINES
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
        <View className="flex-1 gap-4 p-6 pb-10">
            <View className="flex-row items-start justify-between gap-3">
                <View className="min-w-0 flex-1 gap-1">
                    <Text
                        accessibilityRole="header"
                        className="font-semibold text-foreground text-xl"
                    >
                        {`${label} log`}
                    </Text>
                    <Text className="text-muted-foreground text-sm">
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
                    <Lines lines={read.lines} live={read.feed === 'tailing'} />
                </>
            ) : connected || start !== null ? (
                <ActivityIndicator color={colors.primary} />
            ) : (
                <Text className="text-muted-foreground text-sm">
                    The log appears when this phone reaches the Controller.
                </Text>
            )}
        </View>
    )
}

function Lines({ lines, live }: { lines: string[]; live: boolean }) {
    const scroll = useRef<ScrollViewInstance>(null)
    const following = useRef(true)
    if (lines.length === 0) {
        return (
            <Text className="text-muted-foreground text-sm">
                {live
                    ? 'No lines yet. New lines appear here as the service writes them.'
                    : 'This service has written no lines.'}
            </Text>
        )
    }
    return (
        <ScrollView
            accessibilityLabel="Log lines"
            className="min-h-0 flex-1 rounded-sm bg-muted/40"
            contentContainerClassName="gap-1 p-3"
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
    { title: string; description: string; action: string }
> = {
    relaySnapshot: {
        title: 'Live tail needs the Home network',
        description: 'This is a snapshot of the most recent lines.',
        action: 'Refresh',
    },
    lanSnapshot: {
        title: 'Live tail is reconnecting',
        description:
            'This phone is on the Home network, but its live link to the Controller dropped. This is a snapshot of the most recent lines.',
        action: 'Try again',
    },
    lanLost: {
        title: 'Live tail needs the Home network',
        description:
            'This phone lost the Home network, so these lines stopped updating.',
        action: 'Read again',
    },
    idle: {
        title: 'Live tail stopped',
        description:
            'It ended after 30 minutes, so these lines stopped updating.',
        action: 'Tail again',
    },
    closed: {
        title: 'Live tail ended',
        description:
            'The Controller ended this tail, so these lines stopped updating.',
        action: 'Read again',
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
        <View
            accessibilityRole={
                feed === 'relaySnapshot' || feed === 'lanSnapshot'
                    ? undefined
                    : 'alert'
            }
            className="gap-3 rounded-sm border border-warning/40 bg-warning/10 p-4"
        >
            <View className="gap-1">
                <Text className="font-medium text-foreground">
                    {copy.title}
                </Text>
                <Text className="text-muted-foreground text-sm">
                    {copy.description}
                </Text>
            </View>
            <View className="flex-row">
                <Button
                    onPress={onRestart}
                    title={copy.action}
                    variant="outline"
                />
            </View>
        </View>
    )
}

function TruncatedNotice() {
    return (
        <View className="gap-1 rounded-sm border border-warning/40 bg-warning/10 p-4">
            <Text className="font-medium text-foreground">
                Older lines were left out
            </Text>
            <Text className="text-muted-foreground text-sm">
                This snapshot hit its size limit, so it holds only the most
                recent lines.
            </Text>
        </View>
    )
}

function FailureNotice({
    failure,
    label,
    onRetry,
}: {
    failure: Failure
    label: string
    onRetry: () => void
}) {
    const copy = {
        ownerRequired: {
            title: 'Only Owners can read Service logs',
            description:
                'Ask an Owner of this Home to read it, or to check the service for you.',
            retry: false,
        },
        logReaderUnavailable: {
            title: "The Log reader can't be reached",
            description: `Nemu reads every Service log through the Log reader, so this says nothing about ${label} itself. ${label}’s own status is on the System screen.`,
            retry: true,
        },
        tailLimitReached: {
            title: 'Four live tails are already open',
            description:
                'The Controller runs at most four live tails at once. Close one on another device, then try again.',
            retry: true,
        },
        tailNeedsLan: {
            title: 'Live tail needs the Home network',
            description:
                'This phone left the Home network before the tail started.',
            retry: true,
        },
        unreadable: {
            title: `The ${label} log could not be read`,
            description:
                'Nemu could not read this Service log from your Controller.',
            retry: true,
        },
    }[failure]
    return (
        <View
            accessibilityRole="alert"
            className="gap-3 rounded-sm border border-destructive/30 bg-destructive/10 p-4"
        >
            <View className="gap-1">
                <Text className="font-medium text-foreground">
                    {copy.title}
                </Text>
                <Text className="text-muted-foreground text-sm">
                    {copy.description}
                </Text>
            </View>
            {copy.retry ? (
                <View className="flex-row">
                    <Button onPress={onRetry} title="Retry" variant="outline" />
                </View>
            ) : null}
        </View>
    )
}
