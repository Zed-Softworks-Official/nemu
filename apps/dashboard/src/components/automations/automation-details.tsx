'use client'

import {
    DISCARD_AUTOMATION_CHANGES_CONFIRMATION,
    deleteAutomationConfirmation,
    failureTitle,
    STALE_CONTROLS,
    useController,
} from '@nemu/controller'
import { mergeRuns } from '@nemu/controller/automation-draft'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import {
    rereadsAutomation,
    rereadsAutomationRuns,
} from '@nemu/controller/automation-pushes'
import {
    actionText,
    automationAuthorText,
    automationCopy,
    commandOutcomeText,
    conditionText,
    instantText,
    needsAttentionReason,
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
import { AlertDialog } from '@nemu/ui/components/alert-dialog'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@nemu/ui/components/dialog'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import { cn } from '@nemu/ui/lib/utils'
import { PencilIcon, PlayIcon, Trash2Icon, WorkflowIcon } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useCallback, useId, useRef, useState } from 'react'
import { ConfirmButton, ConfirmContent } from '~/components/confirm-button'
import { DisconnectedNotice } from '~/components/dashboard/device-states'
import { PageColumns } from '~/components/dashboard/page'
import { BackLink, PageHeader } from '~/components/dashboard/page-header'
import { EmptyState, LoadFailed, TryAgain } from '~/components/states'
import { useConnected, useOnConnect } from '~/lib/use-on-reconnect'
import { EditAutomation } from './automation-editor'
import {
    failureText,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'

type Runs = { runs: AutomationRun[]; nextCursor: string | null }
type Failure = { title: string; message: string; retry?: () => Promise<void> }

const ALL_AUTOMATIONS = { href: '/automations', label: 'All Automations' }

export function AutomationDetails({ automationId }: { automationId: string }) {
    const { getAutomation, listAutomationRuns } = useController()
    const [automation, setAutomation] = useState<Automation | null>(null)
    const [gone, setGone] = useState(false)
    const connected = useConnected()
    const [error, setError] = useState<string | null>(null)
    const [runs, setRuns] = useState<Runs | null>(null)
    const [runsError, setRunsError] = useState<Failure | null>(null)
    const [editing, setEditing] = useState(false)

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
            setRunsError(null)
        } catch (cause) {
            setRunsError({
                title: failureTitle.loadRunHistory,
                message: failureText(cause),
                retry: loadNewestRuns,
            })
        }
    }, [automationId, listAutomationRuns])

    const loadAll = useCallback(async () => {
        await Promise.all([load(), loadNewestRuns()])
    }, [load, loadNewestRuns])

    useOnConnect(loadAll)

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

    if (gone && !editing) {
        return (
            <div className="space-y-4">
                <BackLink {...ALL_AUTOMATIONS} />
                <EmptyState
                    icon={WorkflowIcon}
                    title={automationCopy.deleted}
                />
            </div>
        )
    }
    if (automation === null) {
        if (!connected) return <BackLink {...ALL_AUTOMATIONS} />
        return error ? (
            <div className="space-y-4">
                <BackLink {...ALL_AUTOMATIONS} />
                <LoadFailed
                    error={error}
                    onRetry={loadAll}
                    title={failureTitle.loadAutomation}
                />
            </div>
        ) : (
            <Skeleton className="h-40 w-full" />
        )
    }

    const stale = !connected || error !== null

    const loadOlder = async () => {
        if (!runs?.nextCursor) return
        try {
            const page = await listAutomationRuns(automationId, {
                cursor: runs.nextCursor,
            })
            setRuns((was) => ({
                runs: mergeRuns(was?.runs ?? [], page.runs),
                nextCursor: page.nextCursor,
            }))
            setRunsError(null)
        } catch (cause) {
            setRunsError({
                title: failureTitle.loadOlderRuns,
                message: failureText(cause),
                retry: loadOlder,
            })
        }
    }

    return (
        <div className="space-y-6">
            <AutomationHeader
                automation={automation}
                editing={editing}
                onChange={setAutomation}
                onEditing={setEditing}
                onRun={(run) =>
                    setRuns(
                        (was) =>
                            was && { ...was, runs: mergeRuns([run], was.runs) }
                    )
                }
                stale={stale}
            />
            {error && connected ? (
                <Notice
                    action={<TryAgain onClick={loadAll} />}
                    description={`${STALE_CONTROLS} ${error}`}
                    title={failureTitle.refreshAutomation}
                    tone="destructive"
                />
            ) : null}
            <PageColumns>
                <AutomationParts automation={automation} stale={stale} />
                <RunHistory
                    error={runsError}
                    onOlder={loadOlder}
                    runs={runs}
                    triggers={automation.triggers}
                />
            </PageColumns>
        </div>
    )
}

type Action = 'enable' | 'run' | 'delete'

const FAILED: Record<Action, string> = {
    enable: failureTitle.changeAutomation,
    run: failureTitle.runAutomation,
    delete: failureTitle.deleteAutomation,
}

function AutomationHeader({
    automation,
    editing,
    stale,
    onChange,
    onEditing,
    onRun,
}: {
    automation: Automation
    editing: boolean
    stale: boolean
    onEditing: (editing: boolean) => void
    onChange: (automation: Automation) => void
    onRun: (run: AutomationRun) => void
}) {
    const { setAutomationEnabled, runAutomationNow, deleteAutomation } =
        useController()
    const router = useRouter()
    const switchId = useId()
    const [busy, setBusy] = useState<Action | null>(null)
    const [error, setError] = useState<Failure | null>(null)
    const disabled = busy !== null || stale

    const act = async (what: Action, work: () => Promise<void>) => {
        setBusy(what)
        setError(null)
        try {
            await work()
        } catch (cause) {
            setError({ title: FAILED[what], message: failureText(cause) })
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
                                disabled={disabled}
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
                                {automationCopy.enabled}
                            </label>
                        </div>
                        <Button
                            busy={busy === 'run'}
                            disabled={disabled}
                            onClick={() =>
                                void act('run', async () =>
                                    onRun(await runAutomationNow(automation.id))
                                )
                            }
                            size="sm"
                        >
                            <PlayIcon data-icon="inline-start" />
                            {busy === 'run'
                                ? automationCopy.runNow.busy
                                : automationCopy.runNow.action}
                        </Button>
                        <EditAutomationDialog
                            automationId={automation.id}
                            disabled={disabled}
                            onOpenChange={onEditing}
                            onSaved={onChange}
                            open={editing}
                        />
                        <ConfirmButton
                            busy={busy === 'delete'}
                            confirmation={deleteAutomationConfirmation(
                                automation.name
                            )}
                            disabled={disabled}
                            onConfirm={() =>
                                void act('delete', async () => {
                                    await deleteAutomation(automation.id)
                                    router.push('/automations')
                                })
                            }
                            variant="destructive"
                        >
                            <Trash2Icon data-icon="inline-start" />
                            Delete Automation
                        </ConfirmButton>
                    </>
                }
                back={ALL_AUTOMATIONS}
                description={automationAuthorText(automation).map((line) => (
                    <p key={line}>{line}</p>
                ))}
                title={automation.name}
            />
            {automation.needsAttention ? (
                <Notice
                    description={needsAttentionReason(
                        automation.needsAttention
                    )}
                    title={automationCopy.needsAttention}
                    tone="warning"
                />
            ) : null}
            {error ? (
                <Notice
                    description={error.message}
                    title={error.title}
                    tone="destructive"
                />
            ) : null}
        </div>
    )
}

function EditAutomationDialog({
    automationId,
    open,
    disabled,
    onOpenChange,
    onSaved,
}: {
    automationId: string
    open: boolean
    disabled: boolean
    onOpenChange: (open: boolean) => void
    onSaved: (saved: Automation) => void
}) {
    const [saving, setSaving] = useState(false)
    const [changed, setChanged] = useState(false)
    const [discarding, setDiscarding] = useState(false)
    const askedFrom = useRef<Element | null>(null)

    function changeOpen(next: boolean) {
        if (saving) return
        if (next || !changed) {
            onOpenChange(next)
            return
        }
        askedFrom.current = document.activeElement
        setDiscarding(true)
    }

    return (
        <Dialog onOpenChange={changeOpen} open={open}>
            <DialogTrigger asChild>
                <Button disabled={disabled} size="sm" variant="outline">
                    <PencilIcon data-icon="inline-start" />
                    Edit
                </Button>
            </DialogTrigger>
            <DialogContent
                className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-2xl"
                onInteractOutside={(event) => event.preventDefault()}
                onOpenAutoFocus={(event) => {
                    event.preventDefault()
                    if (event.currentTarget instanceof HTMLElement) {
                        event.currentTarget.focus()
                    }
                }}
            >
                <DialogHeader className="border-b p-6 pr-14">
                    <DialogTitle>Edit Automation</DialogTitle>
                    <DialogDescription>
                        Saving replaces the whole Automation for everyone in the
                        Home.
                    </DialogDescription>
                </DialogHeader>
                <div className="min-h-0 space-y-6 overflow-y-auto p-6">
                    <DisconnectedNotice />
                    <EditAutomation
                        automationId={automationId}
                        onCancel={() => changeOpen(false)}
                        onChanged={setChanged}
                        onSaved={(saved) => {
                            onSaved(saved)
                            onOpenChange(false)
                        }}
                        onSaving={setSaving}
                    />
                </div>
                <AlertDialog onOpenChange={setDiscarding} open={discarding}>
                    <ConfirmContent
                        cancel="Keep editing"
                        confirmation={DISCARD_AUTOMATION_CHANGES_CONFIRMATION}
                        onCloseAutoFocus={(event) => {
                            event.preventDefault()
                            if (askedFrom.current instanceof HTMLElement) {
                                askedFrom.current.focus()
                            }
                        }}
                        onConfirm={() => onOpenChange(false)}
                    />
                </AlertDialog>
            </DialogContent>
        </Dialog>
    )
}

function AutomationParts({
    automation,
    stale,
}: {
    automation: Automation
    stale: boolean
}) {
    const { timezone } = useHomeClock()
    const lookup = { fields: useStateFieldsIfAny() }
    return (
        <Card>
            <CardHeader>
                <CardTitle>What it does</CardTitle>
                {timezone.timezone ? (
                    <CardDescription>
                        Times are in {timezone.timezone}.
                    </CardDescription>
                ) : null}
            </CardHeader>
            <CardContent
                className={cn(
                    'space-y-4 text-sm',
                    stale && 'text-muted-foreground'
                )}
            >
                <Part title={automationCopy.triggers.title}>
                    {automation.triggers.map((trigger) => (
                        <li key={trigger.id}>{triggerText(trigger, lookup)}</li>
                    ))}
                </Part>
                {automation.conditions.length > 0 ? (
                    <Part title={automationCopy.conditions.title}>
                        {automation.conditions.map((condition, index) => (
                            <li key={index}>
                                {conditionText(condition, lookup)}
                            </li>
                        ))}
                    </Part>
                ) : null}
                <Part title={automationCopy.actions.title}>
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
    error,
    triggers,
    onOlder,
}: {
    runs: Runs | null
    error: Failure | null
    triggers: readonly { id: string }[]
    onOlder: () => Promise<void>
}) {
    const { timezone } = useHomeClock()
    const connected = useConnected()
    const [loading, setLoading] = useState(false)
    return (
        <Card>
            <CardHeader>
                <CardTitle>{automationCopy.runHistory.title}</CardTitle>
                <CardDescription>
                    {automationCopy.runHistory.description}
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                {error && connected ? (
                    <Notice
                        action={
                            error.retry ? (
                                <TryAgain onClick={error.retry} />
                            ) : undefined
                        }
                        description={error.message}
                        title={error.title}
                        tone="destructive"
                    />
                ) : runs === null && connected ? (
                    <Skeleton className="h-16 w-full" />
                ) : null}
                {runs?.runs.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                        {automationCopy.runHistory.empty}
                    </p>
                ) : null}
                <ul
                    aria-label={automationCopy.runHistory.title}
                    className="divide-y"
                >
                    {runs?.runs.map((run) => (
                        <li className="space-y-1 py-2.5 text-sm" key={run.id}>
                            <p className="font-medium">{runResultText(run)}</p>
                            <p className="text-muted-foreground text-xs">
                                {`${instantText(run.ranAt ?? run.dueAt, timezone.timezone)} · ${startedByText(run.startedBy, triggers)}`}
                            </p>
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
                        busy={loading}
                        disabled={loading || !connected}
                        onClick={async () => {
                            setLoading(true)
                            await onOlder()
                            setLoading(false)
                        }}
                        size="sm"
                        variant="outline"
                    >
                        {loading
                            ? automationCopy.runHistory.older.busy
                            : automationCopy.runHistory.older.action}
                    </Button>
                ) : null}
            </CardContent>
        </Card>
    )
}
