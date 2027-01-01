'use client'

import {
    useController,
    useControllerSession,
    webFallbackDismissalStore,
} from '@nemu/controller'
import {
    CONTROLS_PAUSED,
    isShownUpdate,
    type OsUpdateView,
    osUpdateNotice,
    RESTARTING_AFTER_UPDATE,
    RESTARTING_TITLE,
    releaseUpdateTarget,
    releaseUpdateTitle,
    rollbackStuckCopy,
    type ShownUpdate,
    stepMeasured,
    stepPercent,
    stepProgressCopy,
    UPDATE_NOTICE_MS,
    updateFinishedNotice,
    updateStepLabel,
} from '@nemu/controller/update-copy'
import { UpdatesProvider, useOsUpdatingPage } from '@nemu/controller/updates'
import type { StepProgress, UpdateStep } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { CircleCheckIcon, InfoIcon, LoaderCircleIcon } from 'lucide-react'
import { useEffect, useState } from 'react'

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
                    <h1 className="font-semibold text-2xl tracking-tight">
                        {rollbackStuckCopy.title}
                    </h1>
                    <p className="text-muted-foreground text-sm">
                        {rollbackStuckCopy.retrying}
                    </p>
                </div>
            ) : (
                <>
                    <div className="flex items-start gap-3">
                        <Spinner />
                        <div className="space-y-1">
                            <h1 className="font-semibold text-2xl tracking-tight">
                                {releaseUpdateTitle[update.kind]}
                            </h1>
                            {update.phase === 'updating' &&
                            update.ownerDetails?.targetPlatformVersion ? (
                                <p className="text-muted-foreground text-xs">
                                    {releaseUpdateTarget[update.kind]}{' '}
                                    <span className="font-mono">
                                        {
                                            update.ownerDetails
                                                .targetPlatformVersion
                                        }
                                    </span>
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
                        <div className="space-y-1 text-sm">
                            <p className="font-medium">{RESTARTING_TITLE}</p>
                            <p className="text-muted-foreground">
                                {RESTARTING_AFTER_UPDATE}
                            </p>
                        </div>
                    )}
                </>
            )}
            <p className="text-muted-foreground text-sm">{CONTROLS_PAUSED}</p>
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
                <h1 className="font-semibold text-2xl tracking-tight">
                    {view.title}
                </h1>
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
                {view.waiting && view.percent !== null ? (
                    <Bar label={view.step} percent={view.percent} />
                ) : null}
            </div>
            <p className="text-muted-foreground text-sm leading-relaxed">
                {view.detail}
            </p>
            {leave ? (
                <Button onClick={leave} variant="outline">
                    Keep using Nemu
                </Button>
            ) : null}
        </PageFrame>
    )
}

function PageFrame({ children }: { children: React.ReactNode }) {
    return (
        <main className="flex min-h-svh items-center justify-center bg-background p-6">
            <div className="w-full max-w-md space-y-6">{children}</div>
        </main>
    )
}

function Spinner() {
    return (
        <LoaderCircleIcon
            aria-hidden
            className="mt-1.5 size-5 shrink-0 animate-spin text-muted-foreground"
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
            {measured ? (
                <Bar label={label} percent={stepPercent(props.progress)} />
            ) : null}
        </div>
    )
}

function Bar({ label, percent }: { label: string; percent: number }) {
    return (
        <div
            aria-label={label}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={percent}
            className="h-2 overflow-hidden rounded-full bg-muted"
            role="progressbar"
        >
            <div
                className="h-full rounded-full bg-primary transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
                style={{ transform: `translateX(${percent - 100}%)` }}
            />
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
        const timer = setTimeout(() => setDismissed(result), UPDATE_NOTICE_MS)
        return () => clearTimeout(timer)
    }, [result])

    if (dismissed === result) return null
    return (
        <div className="fixed inset-x-0 top-4 z-50 flex justify-center px-4">
            <div className="flex items-center gap-2 rounded-sm bg-popover py-2 pr-2 pl-3 text-popover-foreground text-sm shadow-md ring-1 ring-foreground/10">
                <Icon aria-hidden className="size-4 shrink-0" />
                <output className="max-w-md">{children}</output>
                <Button
                    onClick={() => setDismissed(result)}
                    size="sm"
                    variant="outline"
                >
                    Dismiss
                </Button>
            </div>
        </div>
    )
}
