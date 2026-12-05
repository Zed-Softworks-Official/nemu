'use client'

import { useController } from '@nemu/controller'
import { mergeRuns } from '@nemu/controller/automation-draft'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import {
    rereadsAutomation,
    rereadsAutomationRuns,
} from '@nemu/controller/automation-pushes'
import {
    accountText,
    actionText,
    commandOutcomeText,
    conditionText,
    instantText,
    needsAttentionText,
    runResultText,
    startedByText,
    triggerText,
} from '@nemu/controller/automation-text'
import {
    ApiError,
    AUTOMATION_ERROR_CODES,
    type Automation,
    type AutomationRun,
} from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogMedia,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import {
    ArrowLeftIcon,
    LoaderCircleIcon,
    PencilIcon,
    PlayIcon,
    Trash2Icon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useId, useState } from 'react'
import {
    failureText,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'

type Runs = { runs: AutomationRun[]; nextCursor: string | null }

/**
 * One Automation: what it does, who made it, its recent runs, and Run now,
 * enable or disable, edit and delete. Kept current by Automation pushes.
 */
export function AutomationDetails({ automationId }: { automationId: string }) {
    const { getAutomation, listAutomationRuns } = useController()
    const [automation, setAutomation] = useState<Automation | null>(null)
    const [gone, setGone] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [runs, setRuns] = useState<Runs | null>(null)

    const load = useCallback(async () => {
        try {
            setAutomation(await getAutomation(automationId))
            setError(null)
        } catch (cause) {
            if (
                cause instanceof ApiError &&
                cause.code === AUTOMATION_ERROR_CODES.notFound
            ) {
                setGone(true)
            } else {
                setError(failureText(cause))
            }
        }
    }, [automationId, getAutomation])

    const loadNewestRuns = useCallback(async () => {
        try {
            const page = await listAutomationRuns(automationId)
            setRuns((was) => ({
                runs: mergeRuns(page.runs, was?.runs ?? []),
                nextCursor: was ? was.nextCursor : page.nextCursor,
            }))
        } catch (cause) {
            setError(failureText(cause))
        }
    }, [automationId, listAutomationRuns])

    useEffect(() => {
        void load()
        void loadNewestRuns()
    }, [load, loadNewestRuns])

    useAutomationEvents((event) => {
        if (
            event.type === 'automationChanged' &&
            event.automationId === automationId &&
            event.change === 'deleted'
        ) {
            setGone(true)
            return
        }
        if (rereadsAutomation(event, automationId)) void load()
        if (rereadsAutomationRuns(event, automationId)) void loadNewestRuns()
    })

    if (gone) {
        return (
            <div className="space-y-4">
                <BackLink />
                <p className="text-muted-foreground text-sm">
                    This Automation was deleted.
                </p>
            </div>
        )
    }
    if (automation === null) {
        return error ? (
            <p className="text-destructive text-sm" role="alert">
                {error}
            </p>
        ) : (
            <Skeleton className="h-40 w-full" />
        )
    }

    const loadOlder = async () => {
        if (!runs?.nextCursor) return
        try {
            const page = await listAutomationRuns(automationId, {
                cursor: runs.nextCursor,
            })
            setRuns({
                runs: mergeRuns(runs.runs, page.runs),
                nextCursor: page.nextCursor,
            })
        } catch (cause) {
            setError(failureText(cause))
        }
    }

    return (
        <div className="space-y-6">
            <BackLink />
            <AutomationHeader
                automation={automation}
                onChange={setAutomation}
                onRun={(run) =>
                    setRuns((was) => ({
                        runs: mergeRuns([run], was?.runs ?? []),
                        nextCursor: was?.nextCursor ?? null,
                    }))
                }
            />
            {error ? (
                <p className="text-destructive text-sm" role="alert">
                    {error}
                </p>
            ) : null}
            <AutomationParts automation={automation} />
            <RunHistory
                onOlder={loadOlder}
                runs={runs}
                triggers={automation.triggers}
            />
        </div>
    )
}

function BackLink() {
    return (
        <Link
            className="inline-flex items-center gap-1.5 text-muted-foreground text-sm hover:text-foreground"
            href="/automations"
        >
            <ArrowLeftIcon className="size-4" />
            All Automations
        </Link>
    )
}

function AutomationHeader({
    automation,
    onChange,
    onRun,
}: {
    automation: Automation
    onChange: (automation: Automation) => void
    onRun: (run: AutomationRun) => void
}) {
    const { setAutomationEnabled, runAutomationNow, deleteAutomation } =
        useController()
    const router = useRouter()
    const switchId = useId()
    const [busy, setBusy] = useState<'enable' | 'run' | 'delete' | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [confirming, setConfirming] = useState(false)

    const act = async (
        what: 'enable' | 'run' | 'delete',
        work: () => Promise<void>
    ) => {
        setBusy(what)
        setError(null)
        try {
            await work()
        } catch (cause) {
            setError(failureText(cause))
        } finally {
            setBusy(null)
        }
    }

    return (
        <div className="space-y-3">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="space-y-1.5">
                    <h1 className="font-heading font-semibold text-2xl tracking-tight">
                        {automation.name}
                    </h1>
                    <p className="text-muted-foreground text-xs">
                        Created by {accountText(automation.createdBy)}
                    </p>
                    {automation.lastEditedBy ? (
                        <p className="text-muted-foreground text-xs">
                            Last edited by{' '}
                            {accountText(automation.lastEditedBy)}
                        </p>
                    ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <div className="mr-2 flex items-center gap-2">
                        <Switch
                            checked={automation.enabled}
                            disabled={busy !== null}
                            id={switchId}
                            onCheckedChange={(enabled) =>
                                void act('enable', async () =>
                                    onChange(
                                        await setAutomationEnabled(
                                            automation.id,
                                            enabled
                                        )
                                    )
                                )
                            }
                        />
                        <label className="text-sm" htmlFor={switchId}>
                            Enabled
                        </label>
                    </div>
                    <Button
                        disabled={busy !== null}
                        onClick={() =>
                            void act('run', async () =>
                                onRun(await runAutomationNow(automation.id))
                            )
                        }
                        size="sm"
                        variant="outline"
                    >
                        {busy === 'run' ? (
                            <LoaderCircleIcon
                                className="animate-spin"
                                data-icon="inline-start"
                            />
                        ) : (
                            <PlayIcon data-icon="inline-start" />
                        )}
                        Run now
                    </Button>
                    <Button asChild size="sm" variant="outline">
                        <Link href={`/automations/${automation.id}/edit`}>
                            <PencilIcon data-icon="inline-start" />
                            Edit
                        </Link>
                    </Button>
                    <AlertDialog
                        onOpenChange={(open) => {
                            if (busy !== 'delete') setConfirming(open)
                        }}
                        open={confirming}
                    >
                        <AlertDialogTrigger asChild>
                            <Button
                                disabled={busy !== null}
                                size="sm"
                                variant="destructive"
                            >
                                <Trash2Icon data-icon="inline-start" />
                                Delete
                            </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                            <AlertDialogHeader>
                                <AlertDialogMedia>
                                    <Trash2Icon />
                                </AlertDialogMedia>
                                <AlertDialogTitle>
                                    Delete {automation.name}?
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                    It stops running and its run history is
                                    deleted too, for everyone in the Home.
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel disabled={busy === 'delete'}>
                                    Cancel
                                </AlertDialogCancel>
                                <Button
                                    disabled={busy === 'delete'}
                                    onClick={() =>
                                        void act('delete', async () => {
                                            await deleteAutomation(
                                                automation.id
                                            )
                                            setConfirming(false)
                                            router.push('/automations')
                                        })
                                    }
                                    variant="destructive"
                                >
                                    Delete
                                </Button>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                </div>
            </div>
            {automation.needsAttention ? (
                <p className="flex items-center gap-1.5 text-sm text-warning">
                    <TriangleAlertIcon className="size-4 shrink-0" />
                    {needsAttentionText(automation.needsAttention)}
                </p>
            ) : null}
            {error ? (
                <p className="text-destructive text-sm" role="alert">
                    {error}
                </p>
            ) : null}
        </div>
    )
}

function AutomationParts({ automation }: { automation: Automation }) {
    const { timezone } = useHomeClock()
    const lookup = { fields: useStateFieldsIfAny() }
    return (
        <Card>
            <CardHeader>
                <CardTitle>What it does</CardTitle>
                <CardDescription>
                    Times are in the Home timezone
                    {timezone.timezone ? ` (${timezone.timezone})` : ''}.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-sm">
                <Part title="When any of these happens">
                    {automation.triggers.map((trigger) => (
                        <li key={trigger.id}>{triggerText(trigger, lookup)}</li>
                    ))}
                </Part>
                <Part title="Only if all of these hold">
                    {automation.conditions.length === 0 ? (
                        <li className="text-muted-foreground">No conditions</li>
                    ) : (
                        automation.conditions.map((condition, index) => (
                            <li key={index}>
                                {conditionText(condition, lookup)}
                            </li>
                        ))
                    )}
                </Part>
                <Part title="Do this">
                    {automation.actions.map((action, index) => (
                        <li key={index}>{actionText(action, lookup)}</li>
                    ))}
                </Part>
            </CardContent>
        </Card>
    )
}

function Part({
    title,
    children,
}: {
    title: string
    children: React.ReactNode
}) {
    return (
        <div className="space-y-1.5">
            <p className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
                {title}
            </p>
            <ul className="space-y-1">{children}</ul>
        </div>
    )
}

function RunHistory({
    runs,
    triggers,
    onOlder,
}: {
    runs: Runs | null
    triggers: readonly { id: string }[]
    onOlder: () => Promise<void>
}) {
    const { timezone } = useHomeClock()
    const [loading, setLoading] = useState(false)
    return (
        <Card>
            <CardHeader>
                <CardTitle>Recent runs</CardTitle>
                <CardDescription>
                    Kept for 30 days, up to 200 runs.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                {runs === null ? (
                    <Skeleton className="h-16 w-full" />
                ) : runs.runs.length === 0 ? (
                    <p className="text-muted-foreground text-sm">No runs yet</p>
                ) : null}
                <ul aria-label="Recent runs" className="divide-y">
                    {runs?.runs.map((run) => (
                        <li className="space-y-1 py-2.5 text-sm" key={run.id}>
                            <p className="text-muted-foreground text-xs">
                                {`${instantText(run.ranAt ?? run.dueAt, timezone.timezone)} · ${startedByText(run.startedBy, triggers)}`}
                            </p>
                            <p className="font-medium">{runResultText(run)}</p>
                            {run.actions.length > 0 ? (
                                <div className="space-y-0.5 text-muted-foreground text-xs">
                                    {run.actions.map((action) => (
                                        <p key={action.position}>
                                            {`${action.deviceName}: ${commandOutcomeText(action.outcome, action.errorCode)}`}
                                        </p>
                                    ))}
                                </div>
                            ) : null}
                        </li>
                    ))}
                </ul>
                {runs?.nextCursor ? (
                    <Button
                        disabled={loading}
                        onClick={async () => {
                            setLoading(true)
                            await onOlder()
                            setLoading(false)
                        }}
                        size="sm"
                        variant="outline"
                    >
                        Show older runs
                    </Button>
                ) : null}
            </CardContent>
        </Card>
    )
}
