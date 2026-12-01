'use client'

import { useController } from '@nemu/controller'
import { serviceLabel } from '@nemu/controller/system'
import {
    ApiError,
    type LoggedService,
    type ServiceLogSnapshot,
    serviceLogErrorCode,
} from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    ArrowLeftIcon,
    DownloadIcon,
    LockIcon,
    RefreshCwIcon,
    ScissorsIcon,
    SearchIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { PageHeader } from './page-header'

const MINUTE_MS = 60_000

const SINCE_RANGES = [
    { label: '15 min', ms: 15 * MINUTE_MS },
    { label: '1 h', ms: 60 * MINUTE_MS },
    { label: '6 h', ms: 6 * 60 * MINUTE_MS },
    { label: '24 h', ms: 24 * 60 * MINUTE_MS },
] as const

type SinceRange = (typeof SINCE_RANGES)[number]

type Failure = 'ownerRequired' | 'logReaderUnavailable' | 'unreadable'

type Read =
    | { kind: 'loading' }
    | { kind: 'loaded'; snapshot: ServiceLogSnapshot }
    | { kind: 'failed'; failure: Failure }

function failureOf(error: unknown): Failure {
    if (!(error instanceof ApiError)) return 'unreadable'
    switch (error.code) {
        case serviceLogErrorCode.ownerRequired:
            return 'ownerRequired'
        case serviceLogErrorCode.logReaderUnavailable:
            return 'logReaderUnavailable'
        default:
            return 'unreadable'
    }
}

export function ServiceLog({ service }: { service: LoggedService }) {
    const { status, getServiceLog } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const [range, setRange] = useState<SinceRange>(SINCE_RANGES[3])
    const [attempt, setAttempt] = useState(0)
    const [read, setRead] = useState<Read>({ kind: 'loading' })
    const [search, setSearch] = useState('')
    const snapshot = read.kind === 'loaded' ? read.snapshot : null
    const shown = useMemo(
        () => matching(snapshot?.lines ?? [], search),
        [snapshot, search]
    )

    useEffect(() => {
        if (!connected) return
        let cancelled = false
        const since = new Date(Date.now() - range.ms).toISOString()
        setRead({ kind: 'loading' })
        getServiceLog({ service, since }).then(
            (next) => {
                if (!cancelled) setRead({ kind: 'loaded', snapshot: next })
            },
            (error: unknown) => {
                if (!cancelled) {
                    setRead({ kind: 'failed', failure: failureOf(error) })
                }
            }
        )
        return () => {
            cancelled = true
        }
    }, [attempt, connected, getServiceLog, range, service])

    return (
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
            <PageHeader
                actions={
                    <>
                        <Button asChild size="sm" variant="ghost">
                            <Link href="/system">
                                <ArrowLeftIcon data-icon="inline-start" />
                                System
                            </Link>
                        </Button>
                        <Button
                            disabled={snapshot === null}
                            onClick={() => downloadLines(service, shown)}
                            size="sm"
                            variant="outline"
                        >
                            <DownloadIcon data-icon="inline-start" />
                            Download
                        </Button>
                    </>
                }
                description="Redacted output from this service, read from your Controller when you open it."
                eyebrow="Service log"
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
                    onRetry={() => setAttempt((n) => n + 1)}
                    service={service}
                />
            ) : (
                <Card>
                    <CardContent className="flex flex-col gap-3">
                        {snapshot ? (
                            <>
                                {snapshot.truncated ? (
                                    <div className="flex gap-3 rounded-lg border border-warning/30 bg-warning/5 p-3">
                                        <ScissorsIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                                        <div className="text-sm">
                                            <p className="font-medium">
                                                Older lines were left out
                                            </p>
                                            <p className="text-muted-foreground">
                                                This snapshot hit its size
                                                limit, so it holds only the most
                                                recent lines. A shorter range
                                                may show them all.
                                            </p>
                                        </div>
                                    </div>
                                ) : null}
                                <p className="text-muted-foreground text-xs">
                                    {search
                                        ? `${shown.length} of ${snapshot.lines.length} lines`
                                        : `${snapshot.lines.length} lines`}
                                </p>
                                {search && shown.length === 0 ? (
                                    <p className="text-muted-foreground text-sm">
                                        No loaded line contains “{search}”.
                                    </p>
                                ) : (
                                    <ol
                                        aria-label="Log lines"
                                        className="max-h-[65vh] overflow-auto rounded-md bg-muted/40 p-3 font-mono text-xs leading-relaxed"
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
        </div>
    )
}

function FailureNotice({
    failure,
    service,
    onRetry,
}: {
    failure: Failure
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
            title: "The Log reader can't be reached",
            description: `Nemu reads every Service log through the Log reader, so this says nothing about ${label} itself. ${label}’s own status is on the System page.`,
            retry: true,
        },
        unreadable: {
            icon: TriangleAlertIcon,
            title: `The ${label} log could not be read`,
            description:
                'Nemu could not read this Service log from your Controller.',
            retry: true,
        },
    }[failure]
    const Icon = copy.icon
    return (
        <div
            className="flex flex-col gap-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 sm:flex-row sm:items-center"
            role="alert"
        >
            <Icon className="size-5 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1">
                <p className="font-medium text-sm">{copy.title}</p>
                <p className="text-muted-foreground text-sm">
                    {copy.description}
                </p>
            </div>
            {copy.retry ? (
                <Button onClick={onRetry} size="sm" variant="outline">
                    <RefreshCwIcon data-icon="inline-start" />
                    Retry
                </Button>
            ) : null}
        </div>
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
