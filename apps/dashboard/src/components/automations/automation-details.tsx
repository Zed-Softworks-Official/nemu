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
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import {
    LoaderCircleIcon,
    PencilIcon,
    PlayIcon,
    Trash2Icon,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useId, useState } from 'react'
import { PageColumns } from '~/components/dashboard/page'
import { BackLink, PageHeader } from '~/components/dashboard/page-header'
import {
    failureText,
    LoadFailed,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'

type Runs = { runs: AutomationRun[]; nextCursor: string | null }

const ALL_AUTOMATIONS = { href: '/automations', label: 'All Automations' }

export function AutomationDetails({ automationId }: { automationId: string }) {
    const { getAutomation, listAutomationRuns } = useController()
    const [automation, setAutomation] = useState<Automation | null>(null)
    const [gone, setGone] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [stale, setStale] = useState(false)
    const [runs, setRuns] = useState<Runs | null>(null)

    const load = useCallback(async () => {
        try {
            setAutomation(await getAutomation(automationId))
            setError(null)
            setStale(false)
        } catch (cause) {
            if (
                cause instanceof ApiError &&
                cause.code === AUTOMATION_ERROR_CODES.notFound
            ) {
                setGone(true)
            } else {
                setError(failureText(cause))
                setStale(true)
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
                <BackLink {...ALL_AUTOMATIONS} />
                <p className="text-muted-foreground text-sm">
                    This Automation was deleted.
                </p>
            </div>
        )
    }
    if (automation === null) {
        return error ? (
            <div className="space-y-4">
                <BackLink {...ALL_AUTOMATIONS} />
                <LoadFailed
                    error={error}
                    onRetry={() => {
                        void load()
                        void loadNewestRuns()
                    }}
                    title="Couldn’t load this Automation"
                />
            </div>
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
            <AutomationHeader
                automation={automation}
                onChange={setAutomation}
                onRun={(run) =>
                    setRuns((was) => ({
                        runs: mergeRuns([run], was?.runs ?? []),
                        nextCursor: was?.nextCursor ?? null,
                    }))
                }
                stale={stale}
            />
            {error ? (
                <Notice
                    action={
                        <Button
                            onClick={() => {
                                void load()
                                void loadNewestRuns()
                            }}
                            size="sm"
                            variant="outline"
                        >
                            Try again
                        </Button>
                    }
                    description={error}
                    title="Couldn’t update this Automation"
                    tone="destructive"
                />
            ) : null}
            <PageColumns>
                <AutomationParts automation={automation} />
                <RunHistory
                    onOlder={loadOlder}
                    runs={runs}
                    triggers={automation.triggers}
                />
            </PageColumns>
        </div>
    )
}

function AutomationHeader({
    automation,
    stale,
    onChange,
    onRun,
}: {
    automation: Automation
    stale: boolean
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
            <PageHeader
                actions={
                    <>
                        <div className="mr-2 flex items-center gap-2">
                            <Switch
                                checked={automation.enabled}
                                disabled={busy !== null || stale}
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
                            disabled={busy !== null || stale}
                            onClick={() =>
                                void act('run', async () =>
                                    onRun(await runAutomationNow(automation.id))
                                )
                            }
                            size="sm"
                            variant="outline"
                        >
                            {busy === 'run' ? (
                                <>
                                    <LoaderCircleIcon
                                        className="animate-spin"
                                        data-icon="inline-start"
                                    />
                                    Running…
                                </>
                            ) : (
                                <>
                                    <PlayIcon data-icon="inline-start" />
                                    Run now
                                </>
                            )}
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
                                    disabled={busy !== null || stale}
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
                                    <AlertDialogCancel
                                        disabled={busy === 'delete'}
                                    >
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
                                        {busy === 'delete' ? (
                                            <>
                                                <LoaderCircleIcon
                                                    className="animate-spin"
                                                    data-icon="inline-start"
                                                />
                                                Deleting…
                                            </>
                                        ) : (
                                            'Delete'
                                        )}
                                    </Button>
                                </AlertDialogFooter>
                            </AlertDialogContent>
                        </AlertDialog>
                    </>
                }
                back={ALL_AUTOMATIONS}
                description={
                    <>
                        <p>Created by {accountText(automation.createdBy)}</p>
                        {automation.lastEditedBy ? (
                            <p>
                                Last edited by{' '}
                                {accountText(automation.lastEditedBy)}
                            </p>
                        ) : null}
                    </>
                }
                title={automation.name}
            />
            {automation.needsAttention ? (
                <Notice
                    description={needsAttentionText(automation.needsAttention)}
                    tone="warning"
                />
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
            <p className="font-medium text-muted-foreground text-xs">{title}</p>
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
                <CardTitle>Run history</CardTitle>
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
                <ul aria-label="Run history" className="divide-y">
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
                        {loading ? (
                            <>
                                <LoaderCircleIcon
                                    className="animate-spin"
                                    data-icon="inline-start"
                                />
                                Loading…
                            </>
                        ) : (
                            'Show older runs'
                        )}
                    </Button>
                ) : null}
            </CardContent>
        </Card>
    )
}
