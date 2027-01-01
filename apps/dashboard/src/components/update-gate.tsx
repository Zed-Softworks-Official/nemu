'use client'

import {
    useController,
    useControllerSession,
    webFallbackDismissalStore,
} from '@nemu/controller'
import {
    isShownUpdate,
    type OsUpdateView,
    osUpdateNotice,
    type ShownUpdate,
    stepMeasured,
    stepPercent,
    stepProgressCopy,
    updateFinishedNotice,
    updateStepLabel,
} from '@nemu/controller/update-copy'
import { UpdatesProvider, useOsUpdatingPage } from '@nemu/controller/updates'
import type { StepProgress, UpdateKind, UpdateStep } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { cn } from '@nemu/ui/lib/utils'
import {
    CircleCheckIcon,
    InfoIcon,
    LoaderCircleIcon,
    XIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'

const FINISHED_NOTICE_MS = 10_000

const UPDATE_KIND_TITLES: Record<UpdateKind, string> = {
    install: 'Installing an update',
    rollback: 'Rolling back to the previous Release',
}

export function UpdateGate({ children }: { children: React.ReactNode }) {
    const [dismissals] = useState(webFallbackDismissalStore)
    return (
        <UpdatesProvider dismissals={dismissals}>
            <UpdatingOrApp>{children}</UpdatingOrApp>
        </UpdatesProvider>
    )
}

function UpdatingOrApp({ children }: { children: React.ReactNode }) {
    const { followedUpdate } = useController()
    const role = useControllerSession()?.role
    const osPage = useOsUpdatingPage()

    if (isShownUpdate(followedUpdate)) {
        return <UpdatingPage update={followedUpdate} />
    }
    if (osPage) return <OsUpdatingPage {...osPage} />

    const notice =
        followedUpdate.phase === 'finished'
            ? updateFinishedNotice(followedUpdate.result)
            : role
              ? osUpdateNotice(followedUpdate, role === 'owner')
              : null
    return (
        <>
            {'result' in followedUpdate && notice ? (
                <FinishedNotice result={followedUpdate.result}>
                    {notice}
                </FinishedNotice>
            ) : null}
            {children}
        </>
    )
}

function UpdatingPage({ update }: { update: ShownUpdate }) {
    return (
        <PageFrame>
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
                        <Spinner />
                        <div className="space-y-1">
                            <h1 className="font-semibold text-lg">
                                {UPDATE_KIND_TITLES[update.kind]}
                            </h1>
                            {update.phase === 'updating' &&
                            update.ownerDetails?.targetPlatformVersion ? (
                                <p className="font-mono text-muted-foreground text-xs">
                                    Platform{' '}
                                    {update.ownerDetails.targetPlatformVersion}
                                </p>
                            ) : null}
                        </div>
                    </div>
                    {update.phase === 'updating' ? (
                        <StepBar
                            progress={update.stepProgress}
                            step={update.step}
                            stepCount={update.steps.length}
                            stepNumber={update.steps.indexOf(update.step) + 1}
                        />
                    ) : (
                        <div className="space-y-2">
                            <p className="font-medium text-sm">Restarting…</p>
                            <Bar label="Restarting" percent={null} />
                        </div>
                    )}
                </>
            )}
            <p className="text-muted-foreground text-sm">
                Controls are paused until the update finishes.
            </p>
        </PageFrame>
    )
}

function OsUpdatingPage({
    view,
    leave,
}: {
    view: OsUpdateView
    leave: (() => void) | null
}) {
    return (
        <PageFrame>
            <div className="flex items-start gap-3">
                {view.waiting ? <Spinner /> : null}
                <h1 className="font-semibold text-lg">{view.title}</h1>
            </div>
            <div className="space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                    <p className="font-medium">{view.step}</p>
                    {view.progress ? (
                        <p className="text-muted-foreground tabular-nums">
                            {view.progress}
                        </p>
                    ) : null}
                </div>
                {view.waiting ? (
                    <Bar label={view.step} percent={view.percent} />
                ) : null}
            </div>
            <p className="text-muted-foreground text-sm">{view.detail}</p>
            {leave ? (
                <Button onClick={leave} variant="secondary">
                    Keep using Nemu
                </Button>
            ) : null}
        </PageFrame>
    )
}

function PageFrame({ children }: { children: React.ReactNode }) {
    return (
        <main className="flex min-h-svh items-center justify-center p-5">
            <div className="w-full max-w-md space-y-5 rounded-sm border border-border bg-card p-6 shadow-lg">
                {children}
            </div>
        </main>
    )
}

function Spinner() {
    return (
        <LoaderCircleIcon
            aria-hidden
            className="mt-1 size-5 shrink-0 animate-spin text-muted-foreground"
        />
    )
}

function StepBar(props: {
    step: UpdateStep
    stepNumber: number
    stepCount: number
    progress: StepProgress
}) {
    const label = updateStepLabel[props.step]
    const measured = stepMeasured(props.progress)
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

function FinishedNotice({
    result,
    children,
}: {
    result: { outcome: string }
    children: string
}) {
    const [dismissed, setDismissed] = useState<object | null>(null)
    const Icon = result.outcome === 'installed' ? CircleCheckIcon : InfoIcon

    useEffect(() => {
        const timer = setTimeout(() => setDismissed(result), FINISHED_NOTICE_MS)
        return () => clearTimeout(timer)
    }, [result])

    if (dismissed === result) return null
    return (
        <div className="fixed inset-x-0 top-4 z-50 flex justify-center px-4">
            <div className="flex items-center gap-2 rounded-sm border border-border bg-popover py-2 pr-2 pl-3 text-popover-foreground text-sm shadow-lg">
                <Icon aria-hidden className="size-4 shrink-0" />
                <output className="max-w-md">{children}</output>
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
