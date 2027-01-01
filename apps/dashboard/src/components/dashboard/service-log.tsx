'use client'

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
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    CircleStopIcon,
    DownloadIcon,
    LockIcon,
    PauseIcon,
    PlayIcon,
    RefreshCwIcon,
    ScissorsIcon,
    SearchIcon,
    TimerOffIcon,
    TriangleAlertIcon,
    WifiOffIcon,
} from 'lucide-react'
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Page } from './page'
import { PageHeader } from './page-header'

const MINUTE_MS = 60_000

const SINCE_RANGES = [
    { label: '15 min', ms: 15 * MINUTE_MS },
    { label: '1 h', ms: 60 * MINUTE_MS },
    { label: '6 h', ms: 6 * 60 * MINUTE_MS },
    { label: '24 h', ms: 24 * 60 * MINUTE_MS },
] as const

type SinceRange = (typeof SINCE_RANGES)[number]

type Feed =
    | { kind: 'snapshot' }
    | { kind: 'live' }
    | { kind: 'paused'; held: string[]; arrived: number }
    | { kind: 'ended'; reason: ServiceLogTailEndReason }

type Read =
    | { kind: 'loading' }
    | {
          kind: 'loaded'
          lines: string[]
          truncated: boolean
          dropped: boolean
          feed: Feed
      }
    | { kind: 'failed'; failure: ServiceLogFailure }

type Start = Extract<Feed, { kind: 'snapshot' | 'live' }>

type ReadEvent =
    | { type: 'loading' }
    | { type: 'loaded'; snapshot: ServiceLogSnapshot; start: Start }
    | { type: 'failed'; failure: ServiceLogFailure }
    | { type: 'line'; line: string }
    | { type: 'ended'; reason: ServiceLogTailEndReason }
    | { type: 'pause' }
    | { type: 'resume' }

function kept(lines: string[]): string[] {
    return lines.length > SERVICE_LOG_MAX_LINES
        ? lines.slice(-SERVICE_LOG_MAX_LINES)
        : lines
}

function readReducer(read: Read, event: ReadEvent): Read {
    switch (event.type) {
        case 'loading':
            return { kind: 'loading' }
        case 'failed':
            return { kind: 'failed', failure: event.failure }
        case 'loaded':
            return {
                kind: 'loaded',
                lines: kept(event.snapshot.lines),
                truncated: event.snapshot.truncated,
                dropped: event.snapshot.lines.length > SERVICE_LOG_MAX_LINES,
                feed: event.start,
            }
    }
    if (read.kind !== 'loaded') return read
    const { feed } = read
    const held = feed.kind === 'paused' ? feed.held : []
    const heldDropped =
        feed.kind === 'paused' && feed.arrived > feed.held.length
    const shown = (lines: string[], next: Feed): Read => ({
        ...read,
        lines: kept(lines),
        dropped:
            read.dropped || heldDropped || lines.length > SERVICE_LOG_MAX_LINES,
        feed: next,
    })
    switch (event.type) {
        case 'line':
            if (feed.kind === 'live') {
                return shown([...read.lines, event.line], feed)
            }
            if (feed.kind === 'paused') {
                return {
                    ...read,
                    feed: {
                        kind: 'paused',
                        held: kept([...held, event.line]),
                        arrived: feed.arrived + 1,
                    },
                }
            }
            return read
        case 'ended':
            if (feed.kind !== 'live' && feed.kind !== 'paused') return read
            return shown([...read.lines, ...held], {
                kind: 'ended',
                reason: event.reason,
            })
        case 'pause':
            return feed.kind === 'live'
                ? { ...read, feed: { kind: 'paused', held: [], arrived: 0 } }
                : read
        case 'resume':
            return feed.kind === 'paused'
                ? shown([...read.lines, ...held], { kind: 'live' })
                : read
    }
}

export function ServiceLog({ service }: { service: LoggedService }) {
    const { connection, reprobe } = useController()
    const mode = connection.getStatus().mode
    const connected = mode === 'lan' || mode === 'relay'
    const [reached, setReached] = useState(connected ? connection : null)
    if (connected && reached !== connection) setReached(connection)
    const [range, setRange] = useState<SinceRange>(SINCE_RANGES[3])
    const [attempt, setAttempt] = useState(0)
    const [read, dispatch] = useReducer(readReducer, { kind: 'loading' })
    const [search, setSearch] = useState('')
    const loaded = read.kind === 'loaded' ? read : null
    const shown = useMemo(
        () => matching(loaded?.lines ?? [], search),
        [loaded?.lines, search]
    )
    const linesRef = useRef<HTMLOListElement>(null)
    const following = loaded?.feed.kind === 'live'
    const readAgain = () => setAttempt((n) => n + 1)
    const reconnectAndReadAgain = () => {
        void reprobe().finally(readAgain)
    }

    useEffect(() => {
        if (!reached) return
        let cancelled = false
        let tail: ServiceLogTail | null = null
        const request = {
            service,
            since: new Date(Date.now() - range.ms).toISOString(),
        }
        const status = reached.getStatus()
        const start: Start =
            status.mode === 'lan' ? { kind: 'live' } : { kind: 'snapshot' }
        dispatch({ type: 'loading' })
        const snapshot =
            start.kind === 'live'
                ? reached
                      .tailServiceLog(request, {
                          onLine: (line) => {
                              if (!cancelled) dispatch({ type: 'line', line })
                          },
                          onEnd: (reason) => {
                              if (!cancelled)
                                  dispatch({ type: 'ended', reason })
                          },
                      })
                      .then((started) => {
                          tail = started
                          if (cancelled) started.close()
                          return started.snapshot
                      })
                : reached.getServiceLog(request)
        snapshot.then(
            (next) => {
                if (!cancelled)
                    dispatch({ type: 'loaded', snapshot: next, start })
            },
            (error: unknown) => {
                if (!cancelled) {
                    dispatch({
                        type: 'failed',
                        failure: serviceLogFailureOf(error),
                    })
                }
            }
        )
        return () => {
            cancelled = true
            tail?.close()
        }
    }, [attempt, range, reached, service])

    useEffect(() => {
        const list = linesRef.current
        if (following && list && shown.length > 0) {
            list.scrollTop = list.scrollHeight
        }
    }, [following, shown])

    return (
        <Page>
            <PageHeader
                actions={
                    <Button
                        disabled={loaded === null}
                        onClick={() => downloadLines(service, shown)}
                        size="sm"
                        variant="outline"
                    >
                        <DownloadIcon data-icon="inline-start" />
                        Download
                    </Button>
                }
                back={{ href: '/system', label: 'System' }}
                description="Redacted output from this service, read from your Controller. It updates live on your Home network."
                title={serviceLabel(service)}
            />
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative w-full sm:max-w-sm">
                    <SearchIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-4 text-muted-foreground" />
                    <Input
                        aria-label="Search lines"
                        className="pl-8"
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="Search loaded lines"
                        type="search"
                        value={search}
                    />
                </div>
                <fieldset className="flex flex-wrap gap-1">
                    <legend className="sr-only">Since</legend>
                    {SINCE_RANGES.map((choice) => (
                        <Button
                            aria-pressed={choice === range}
                            key={choice.label}
                            onClick={() => setRange(choice)}
                            size="sm"
                            variant={choice === range ? 'secondary' : 'ghost'}
                        >
                            {choice.label}
                        </Button>
                    ))}
                </fieldset>
            </div>
            {read.kind === 'failed' ? (
                <FailureNotice
                    failure={read.failure}
                    onRetry={
                        read.failure === 'tailNeedsLan'
                            ? reconnectAndReadAgain
                            : readAgain
                    }
                    service={service}
                />
            ) : (
                <Card>
                    <CardContent className="flex flex-col gap-3">
                        {loaded ? (
                            <>
                                {loaded.feed.kind === 'ended' ? (
                                    <EndedNotice
                                        onResume={
                                            loaded.feed.reason === 'lanLost'
                                                ? reconnectAndReadAgain
                                                : readAgain
                                        }
                                        reason={loaded.feed.reason}
                                        service={service}
                                    />
                                ) : null}
                                {loaded.truncated ? (
                                    <Notice
                                        description="This snapshot hit its size limit, so it holds only the most recent lines. A shorter range may show them all."
                                        icon={ScissorsIcon}
                                        title="Older lines were left out"
                                        tone="warning"
                                    />
                                ) : null}
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <p className="text-muted-foreground text-xs tabular-nums">
                                        {lineCount(loaded, shown, search)}
                                    </p>
                                    <FeedControls
                                        feed={loaded.feed}
                                        onPause={() =>
                                            dispatch({ type: 'pause' })
                                        }
                                        onResume={() =>
                                            dispatch({ type: 'resume' })
                                        }
                                    />
                                </div>
                                {search && shown.length === 0 ? (
                                    <p className="text-muted-foreground text-sm">
                                        No loaded line contains “{search}”.
                                    </p>
                                ) : (
                                    <ol
                                        aria-label="Log lines"
                                        className="max-h-[65vh] overflow-auto rounded-sm bg-muted/40 p-3 font-mono text-xs leading-relaxed"
                                        ref={linesRef}
                                    >
                                        {shown.map((line, index) => (
                                            <li
                                                className="whitespace-pre-wrap break-all"
                                                key={index}
                                            >
                                                {line}
                                            </li>
                                        ))}
                                    </ol>
                                )}
                            </>
                        ) : (
                            <Skeleton className="h-64" />
                        )}
                    </CardContent>
                </Card>
            )}
        </Page>
    )
}

function lineCount(
    loaded: { lines: string[]; dropped: boolean },
    shown: string[],
    search: string
): string {
    const total = loaded.lines.length.toLocaleString('en-US')
    const count = search
        ? `${shown.length.toLocaleString('en-US')} of ${total} lines`
        : `${total} lines`
    return loaded.dropped
        ? `${count} · older lines dropped to keep the latest ${SERVICE_LOG_MAX_LINES.toLocaleString('en-US')}`
        : count
}

function FeedControls({
    feed,
    onPause,
    onResume,
}: {
    feed: Feed
    onPause: () => void
    onResume: () => void
}) {
    switch (feed.kind) {
        case 'snapshot':
            return (
                <p className="text-muted-foreground text-xs">
                    Snapshot. Live tail works on your Home network.
                </p>
            )
        case 'ended':
            return null
        case 'live':
            return (
                <div className="flex items-center gap-2">
                    <span className="flex items-center gap-1.5 font-medium text-xs">
                        <span className="size-2 rounded-full bg-primary" />
                        Live
                    </span>
                    <Button onClick={onPause} size="sm" variant="outline">
                        <PauseIcon data-icon="inline-start" />
                        Pause
                    </Button>
                </div>
            )
        case 'paused':
            return (
                <div className="flex items-center gap-2">
                    <span className="text-muted-foreground text-xs tabular-nums">
                        Paused
                        {feed.arrived > 0
                            ? ` · ${feed.arrived.toLocaleString('en-US')} new ${feed.arrived === 1 ? 'line' : 'lines'}`
                            : ''}
                    </span>
                    <Button onClick={onResume} size="sm" variant="outline">
                        <PlayIcon data-icon="inline-start" />
                        Resume
                    </Button>
                </div>
            )
    }
}

function EndedNotice({
    reason,
    service,
    onResume,
}: {
    reason: ServiceLogTailEndReason
    service: LoggedService
    onResume: () => void
}) {
    const label = serviceLabel(service)
    const copy = {
        lanLost: {
            icon: WifiOffIcon,
            title: 'Live tail needs the Home network',
            description:
                'This browser lost its connection to your Controller on the Home network, so these lines stopped updating.',
            action: 'Try again',
        },
        idle: {
            icon: TimerOffIcon,
            title: 'Live tail stopped after 30 minutes without activity',
            description:
                'Nemu ends a live tail nobody is using, so these lines stopped updating.',
            action: 'Resume live tail',
        },
        closed: {
            icon: CircleStopIcon,
            title: 'Live tail ended',
            description: `The ${label} log stopped, for example because the service restarted, so these lines stopped updating.`,
            action: 'Resume live tail',
        },
    }[reason]
    return (
        <Notice
            action={
                <Button onClick={onResume} size="sm" variant="outline">
                    <RefreshCwIcon data-icon="inline-start" />
                    {copy.action}
                </Button>
            }
            description={copy.description}
            icon={copy.icon}
            title={copy.title}
            tone="warning"
        />
    )
}

function FailureNotice({
    failure,
    service,
    onRetry,
}: {
    failure: ServiceLogFailure
    service: LoggedService
    onRetry: () => void
}) {
    const label = serviceLabel(service)
    const copy = {
        ownerRequired: {
            icon: LockIcon,
            title: 'Only Owners can read Service logs',
            description:
                'Ask an Owner of this Home to read it, or to check the service for you.',
            retry: false,
        },
        logReaderUnavailable: {
            icon: TriangleAlertIcon,
            title: 'The Log reader can’t be reached',
            description: `Nemu reads every Service log through the Log reader, so this says nothing about ${label} itself. ${label}’s own status is on the System page.`,
            retry: true,
        },
        tailLimitReached: {
            icon: TriangleAlertIcon,
            title: '4 Service logs are already live on this Controller',
            description:
                'A Controller runs at most 4 live tails at once. Close a Service log open in another tab or browser, then try again.',
            retry: true,
        },
        tailNeedsLan: {
            icon: WifiOffIcon,
            title: 'Live tail needs the Home network',
            description:
                'This browser is no longer reaching your Controller on the Home network. Try again to read a snapshot instead.',
            retry: true,
        },
        unreadable: {
            icon: TriangleAlertIcon,
            title: `Couldn’t read the ${label} log`,
            description: 'Your Controller didn’t return this Service log.',
            retry: true,
        },
    }[failure]
    const Icon = copy.icon
    return (
        <Empty className="min-h-80 border" role="alert">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <Icon />
                </EmptyMedia>
                <EmptyTitle>{copy.title}</EmptyTitle>
                <EmptyDescription>{copy.description}</EmptyDescription>
            </EmptyHeader>
            {copy.retry ? (
                <EmptyContent>
                    <Button onClick={onRetry} size="sm" variant="outline">
                        <RefreshCwIcon data-icon="inline-start" />
                        Try again
                    </Button>
                </EmptyContent>
            ) : null}
        </Empty>
    )
}

function downloadLines(service: LoggedService, lines: string[]) {
    const stamp = new Date()
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z')
        .replaceAll(':', '-')
    const text = lines.map((line) => `${line}\n`).join('')
    const url = URL.createObjectURL(
        new Blob([text], { type: 'text/plain;charset=utf-8' })
    )
    const link = document.createElement('a')
    link.href = url
    link.download = `${service}-log-${stamp}.txt`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url))
}

function matching(lines: string[], search: string): string[] {
    const needle = search.trim().toLowerCase()
    if (!needle) return lines
    return lines.filter((line) => line.toLowerCase().includes(needle))
}
