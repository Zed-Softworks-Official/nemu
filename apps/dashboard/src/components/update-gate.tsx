'use client'

import { type FollowedUpdate, useController } from '@nemu/controller'
import type { StepProgress, UpdateResult, UpdateStep } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { cn } from '@nemu/ui/lib/utils'
import { CircleCheckIcon, LoaderCircleIcon, XIcon } from 'lucide-react'
import { useEffect, useState } from 'react'

import {
    stepPercent,
    stepProgressCopy,
    UPDATE_KIND_TITLES,
    UPDATE_STEP_LABELS,
    updateFinishedNotice,
} from '~/lib/update-copy'

/**
 * How often the dashboard reads Release status to notice an Update started
 * elsewhere: by another device, or the Updater's hourly check.
 */
export const UPDATE_CHECK_MS = 60_000
const FINISHED_NOTICE_MS = 10_000

type ShownUpdate = Extract<
    FollowedUpdate,
    { phase: 'updating' | 'restarting' | 'rollbackStuck' }
>

function isShown(update: FollowedUpdate): update is ShownUpdate {
    return (
        update.phase === 'updating' ||
        update.phase === 'restarting' ||
        update.phase === 'rollbackStuck'
    )
}

/**
 * Replaces the whole app with the Updating page while the Controller runs an
 * Update, and hands it back with a short notice when the Update ends.
 */
export function UpdateGate(props: { children: React.ReactNode }) {
    const { status, followedUpdate, getReleaseStatus } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'

    useEffect(() => {
        if (!connected) return
        const read = () => void getReleaseStatus().catch(() => {})
        read()
        const timer = setInterval(read, UPDATE_CHECK_MS)
        return () => clearInterval(timer)
    }, [connected, getReleaseStatus])

    if (isShown(followedUpdate)) {
        return <UpdatingPage update={followedUpdate} />
    }
    return (
        <>
            {followedUpdate.phase === 'finished' ? (
                <FinishedNotice result={followedUpdate.result} />
            ) : null}
            {props.children}
        </>
    )
}

function UpdatingPage({ update }: { update: ShownUpdate }) {
    return (
        <main className="flex min-h-svh items-center justify-center p-5">
            <div className="w-full max-w-md space-y-5 rounded-2xl border border-border bg-card p-6 shadow-lg">
                {update.phase === 'rollbackStuck' ? (
                    <div className="space-y-2">
                        <h1 className="font-semibold text-lg">
                            The rollback is stuck
                        </h1>
                        <p className="text-muted-foreground text-sm">
                            The Controller couldn’t finish rolling back and is
                            retrying.
                        </p>
                    </div>
                ) : (
                    <>
                        <div className="flex items-start gap-3">
                            <LoaderCircleIcon
                                aria-hidden
                                className="mt-1 size-5 shrink-0 animate-spin text-muted-foreground"
                            />
                            <div className="space-y-1">
                                <h1 className="font-semibold text-lg">
                                    {UPDATE_KIND_TITLES[update.kind]}
                                </h1>
                                {update.phase === 'updating' &&
                                update.ownerDetails?.targetPlatformVersion ? (
                                    <p className="font-mono text-muted-foreground text-xs">
                                        Platform{' '}
                                        {
                                            update.ownerDetails
                                                .targetPlatformVersion
                                        }
                                    </p>
                                ) : null}
                            </div>
                        </div>
                        {update.phase === 'updating' ? (
                            <StepBar
                                progress={update.stepProgress}
                                step={update.step}
                                stepCount={update.steps.length}
                                stepNumber={
                                    update.steps.indexOf(update.step) + 1
                                }
                            />
                        ) : (
                            <div className="space-y-2">
                                <p className="font-medium text-sm">
                                    Restarting…
                                </p>
                                <Bar label="Restarting" percent={null} />
                            </div>
                        )}
                    </>
                )}
                <p className="text-muted-foreground text-sm">
                    Controls are paused until the update finishes.
                </p>
            </div>
        </main>
    )
}

function StepBar(props: {
    step: UpdateStep
    stepNumber: number
    stepCount: number
    progress: StepProgress
}) {
    const label = UPDATE_STEP_LABELS[props.step]
    const measured = props.progress.total > 0
    return (
        <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-3 text-sm">
                <p className="font-medium">
                    Step {props.stepNumber} of {props.stepCount}: {label}
                </p>
                {measured ? (
                    <p className="text-muted-foreground tabular-nums">
                        {stepProgressCopy(props.step, props.progress)}
                    </p>
                ) : null}
            </div>
            <Bar
                label={label}
                percent={measured ? stepPercent(props.progress) : null}
            />
        </div>
    )
}

/** A step's bar; `null` while the step has measured nothing yet. */
function Bar({ label, percent }: { label: string; percent: number | null }) {
    return (
        <div
            aria-label={label}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={percent ?? undefined}
            className={cn(
                'h-2 overflow-hidden rounded-full bg-muted',
                percent === null && 'animate-pulse'
            )}
            role="progressbar"
        >
            {percent === null ? null : (
                <div
                    className="h-full rounded-full bg-primary transition-[width] duration-500"
                    style={{ width: `${percent}%` }}
                />
            )}
        </div>
    )
}

function FinishedNotice({ result }: { result: UpdateResult }) {
    const [dismissed, setDismissed] = useState<UpdateResult | null>(null)

    useEffect(() => {
        const timer = setTimeout(() => setDismissed(result), FINISHED_NOTICE_MS)
        return () => clearTimeout(timer)
    }, [result])

    if (dismissed === result) return null
    return (
        <div className="fixed inset-x-0 top-4 z-50 flex justify-center px-4">
            <div className="flex items-center gap-2 rounded-xl border border-border bg-popover py-2 pr-2 pl-3 text-popover-foreground text-sm shadow-lg">
                <CircleCheckIcon aria-hidden className="size-4" />
                <output>{updateFinishedNotice(result)}</output>
                <Button
                    aria-label="Dismiss"
                    onClick={() => setDismissed(result)}
                    size="icon-sm"
                    variant="ghost"
                >
                    <XIcon />
                </Button>
            </div>
        </div>
    )
}
