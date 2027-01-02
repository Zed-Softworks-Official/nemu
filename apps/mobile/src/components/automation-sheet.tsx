import {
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
import { useHomeTimeAndPlace } from '@nemu/controller/home-time-and-place'
import {
    ApiError,
    AUTOMATION_ERROR_CODES,
    type Automation,
    type AutomationRun,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { Pencil, Play, ServerOff, Trash2, Workflow } from 'lucide-react-native'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import {
    AutomationEditor,
    useAutomationEditorInputs,
} from '~/components/automation-editor'
import { Confirmation } from '~/components/confirmation'
import { ControllerSheet, SheetSection } from '~/components/controller-sheet'
import { useHomeControl } from '~/components/home-control'
import { NativeToggle } from '~/components/native-toggle'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'
import { useAutomationsSupported } from '~/lib/use-automations-supported'
import { useOnReconnect } from '~/lib/use-on-reconnect'

const MISSING = 'The Automation and its runs'

export function AutomationSheet({
    automationId,
    onClose,
}: {
    automationId: string
    onClose: () => void
}) {
    const supported = useAutomationsSupported()
    if (supported) {
        return (
            <AutomationDetails automationId={automationId} onClose={onClose} />
        )
    }
    return (
        <ControllerSheet
            missing={supported === null ? MISSING : undefined}
            onClose={onClose}
            title="Automation"
        >
            <AutomationsUnavailable supported={supported} />
        </ControllerSheet>
    )
}

export function AutomationsUnavailable({
    supported,
}: {
    supported: false | null
}) {
    const { live } = useHomeControl()
    if (supported === false) {
        return (
            <Empty
                description={automationCopy.unsupported.description}
                icon={ServerOff}
                title={automationCopy.unsupported.title}
            />
        )
    }
    return live ? <Reading label="Checking for Automations…" /> : null
}

function Reading({ label }: { label: string }) {
    return (
        <ActivityIndicator accessibilityLabel={label} color={colors.primary} />
    )
}

type Loaded =
    | { state: 'loading' }
    | { state: 'gone' }
    | { state: 'failed'; error: string }
    | { state: 'loaded'; automation: Automation; refreshError?: string }

function useAutomation(automationId: string) {
    const { connection, getAutomation } = useController()
    const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })

    const refresh = useCallback(async () => {
        try {
            setLoaded({
                state: 'loaded',
                automation: await getAutomation(automationId),
            })
        } catch (cause) {
            if (
                cause instanceof ApiError &&
                cause.code === AUTOMATION_ERROR_CODES.notFound
            ) {
                setLoaded({ state: 'gone' })
                return
            }
            const error = errorMessage(cause, '')
            setLoaded((was) =>
                was.state === 'loaded'
                    ? { ...was, refreshError: error }
                    : { state: 'failed', error }
            )
        }
    }, [automationId, getAutomation])

    useEffect(() => {
        void refresh()
        return connection.subscribeEvents((event) => {
            if (!rereadsAutomation(event, automationId)) return
            if (
                event.type === 'automationChanged' &&
                event.change === 'deleted'
            )
                setLoaded({ state: 'gone' })
            else void refresh()
        })
    }, [automationId, connection, refresh])

    useOnReconnect(
        useCallback(() => {
            setLoaded((was) =>
                was.state === 'failed' ? { state: 'loading' } : was
            )
            void refresh()
        }, [refresh])
    )

    return { loaded, setLoaded, refresh }
}

function AutomationDetails({
    automationId,
    onClose,
}: {
    automationId: string
    onClose: () => void
}) {
    const { live } = useHomeControl()
    const { loaded, setLoaded, refresh } = useAutomation(automationId)
    const [editing, setEditing] = useState(false)
    const [opened, setOpened] = useState<Automation | null>(null)
    const shown = loaded.state === 'loaded' ? loaded.automation : opened

    if (editing && shown) {
        return (
            <EditAutomationSheet
                automation={shown}
                onCancel={() => setEditing(false)}
                onSaved={(saved) => {
                    setLoaded({ state: 'loaded', automation: saved })
                    setEditing(false)
                }}
            />
        )
    }
    if (loaded.state !== 'loaded') {
        return (
            <ControllerSheet
                missing={loaded.state === 'gone' ? undefined : MISSING}
                onClose={onClose}
                title="Automation"
            >
                {loaded.state === 'gone' ? (
                    <Empty icon={Workflow} title={automationCopy.deleted} />
                ) : !live ? null : loaded.state === 'failed' ? (
                    <Empty
                        description={loaded.error}
                        failed
                        title={failureTitle.loadAutomation}
                    >
                        <RetryButton onRetry={refresh} />
                    </Empty>
                ) : (
                    <Reading label="Reading the Automation…" />
                )}
            </ControllerSheet>
        )
    }
    const { automation, refreshError } = loaded
    return (
        <ControllerSheet
            detail={automation.enabled ? 'On' : 'Off'}
            onClose={onClose}
            title={automation.name}
        >
            <Overview
                automation={automation}
                onChanged={(next) =>
                    setLoaded({ state: 'loaded', automation: next })
                }
                onClose={onClose}
                onEdit={() => {
                    setOpened(automation)
                    setEditing(true)
                }}
                onRefresh={refresh}
                refreshError={refreshError}
            />
        </ControllerSheet>
    )
}

function EditAutomationSheet({
    automation,
    onCancel,
    onSaved,
}: {
    automation: Automation
    onCancel: () => void
    onSaved: (automation: Automation) => void
}) {
    const inputs = useAutomationEditorInputs(automation)
    return (
        <ControllerSheet
            missing={inputs.missing}
            onClose={onCancel}
            title={`Edit ${automation.name}`}
        >
            <AutomationEditor
                automation={automation}
                inputs={inputs}
                onSaved={onSaved}
            />
        </ControllerSheet>
    )
}

type Action = 'enable' | 'run' | 'delete'

const FAILED: Record<Action, string> = {
    enable: failureTitle.changeAutomation,
    run: failureTitle.runAutomation,
    delete: failureTitle.deleteAutomation,
}

function Overview({
    automation,
    onChanged,
    onEdit,
    onClose,
    onRefresh,
    refreshError,
}: {
    automation: Automation
    onChanged: (automation: Automation) => void
    onEdit: () => void
    onClose: () => void
    onRefresh: () => Promise<void>
    refreshError?: string
}) {
    const { setAutomationEnabled, runAutomationNow, deleteAutomation } =
        useController()
    const { live: reachable } = useHomeControl()
    const { loaded: home } = useHomeTimeAndPlace()
    const timezone = home?.timezone.timezone ?? null
    const [running, setRunning] = useState<Action | null>(null)
    const [error, setError] = useState<{
        action: Action
        message: string
    } | null>(null)
    const busy = running !== null
    const stale = refreshError !== undefined
    const [confirmDelete, setConfirmDelete] = useState(false)
    const [ranNow, setRanNow] = useState(0)
    const fields = useStateFieldsIfAny()

    async function run(action: Action, work: () => Promise<void>) {
        setRunning(action)
        setError(null)
        try {
            await work()
        } catch (cause) {
            setError({ action, message: errorMessage(cause, '') })
        } finally {
            setRunning(null)
        }
    }

    const disabled = busy || !reachable || stale
    const valueClass = cn(
        'text-sm',
        reachable && !stale ? 'text-foreground' : 'text-muted-foreground'
    )

    return (
        <>
            {stale && reachable ? (
                <Notice
                    description={`${STALE_CONTROLS} ${refreshError}`.trim()}
                    title={failureTitle.refreshAutomation}
                    tone="destructive"
                >
                    <RetryButton onRetry={onRefresh} />
                </Notice>
            ) : null}
            {automation.needsAttention ? (
                <Notice
                    description={needsAttentionReason(
                        automation.needsAttention
                    )}
                    title={automationCopy.needsAttention}
                    tone="warning"
                />
            ) : null}
            <View className="min-h-12 flex-row items-center justify-between gap-3">
                <Text className="text-foreground text-sm">
                    {automationCopy.enabled}
                </Text>
                <NativeToggle
                    disabled={disabled}
                    label={automationCopy.enabled}
                    onValueChange={(enabled) =>
                        void run('enable', async () => {
                            onChanged(
                                await setAutomationEnabled(
                                    automation.id,
                                    enabled
                                )
                            )
                        })
                    }
                    value={automation.enabled}
                />
            </View>
            <View className="flex-row flex-wrap gap-2">
                <Button
                    busy={running === 'run'}
                    disabled={disabled}
                    icon={Play}
                    onPress={() =>
                        void run('run', async () => {
                            await runAutomationNow(automation.id)
                            setRanNow((count) => count + 1)
                        })
                    }
                    title={
                        running === 'run'
                            ? automationCopy.runNow.busy
                            : automationCopy.runNow.action
                    }
                />
                <Button
                    disabled={disabled}
                    icon={Pencil}
                    onPress={onEdit}
                    title="Edit"
                    variant="outline"
                />
                {confirmDelete ? null : (
                    <Button
                        disabled={disabled}
                        icon={Trash2}
                        onPress={() => setConfirmDelete(true)}
                        title="Delete Automation"
                        variant="destructive"
                    />
                )}
            </View>
            {confirmDelete ? (
                <Confirmation
                    busy={running === 'delete'}
                    copy={deleteAutomationConfirmation(automation.name)}
                    disabled={disabled}
                    onCancel={() => setConfirmDelete(false)}
                    onConfirm={() =>
                        void run('delete', async () => {
                            await deleteAutomation(automation.id)
                            onClose()
                        })
                    }
                />
            ) : null}
            {error ? (
                <Notice
                    description={error.message}
                    title={FAILED[error.action]}
                    tone="destructive"
                />
            ) : null}
            <SheetSection title={automationCopy.triggers.title}>
                {automation.triggers.map((trigger) => (
                    <Text className={valueClass} key={trigger.id}>
                        {triggerText(trigger, { fields })}
                    </Text>
                ))}
            </SheetSection>
            {automation.conditions.length > 0 ? (
                <SheetSection title={automationCopy.conditions.title}>
                    {automation.conditions.map((condition, index) => (
                        <Text
                            className={valueClass}
                            key={`${condition.kind}-${index}`}
                        >
                            {conditionText(condition, { fields })}
                        </Text>
                    ))}
                </SheetSection>
            ) : null}
            <SheetSection title={automationCopy.actions.title}>
                {automation.actions.map((action, index) => (
                    <Text
                        className={valueClass}
                        key={`${action.deviceId}-${index}`}
                    >
                        {actionText(action, { fields })}
                    </Text>
                ))}
            </SheetSection>
            <View className="gap-1">
                {automationAuthorText(automation).map((line) => (
                    <Text className="text-muted-foreground text-sm" key={line}>
                        {line}
                    </Text>
                ))}
                {timezone ? (
                    <Text className="text-muted-foreground text-sm">
                        Times are in {timezone}.
                    </Text>
                ) : null}
            </View>
            <RunHistory
                automation={automation}
                refreshKey={ranNow}
                timezone={timezone}
            />
        </>
    )
}

type Runs = { runs: AutomationRun[]; cursor: string | null }

function RunHistory({
    automation,
    timezone,
    refreshKey,
}: {
    automation: Automation
    timezone: string | null
    refreshKey: number
}) {
    const { connection, listAutomationRuns } = useController()
    const [loaded, setLoaded] = useState<Runs | null>(null)
    const [error, setError] = useState<{
        title: string
        message: string
        retry: () => Promise<void>
    } | null>(null)
    const { live } = useHomeControl()
    const [loadingOlder, setLoadingOlder] = useState(false)
    const automationId = automation.id
    const runs = loaded?.runs ?? null
    const cursor = loaded?.cursor ?? null

    const reload = useCallback(async () => {
        try {
            const page = await listAutomationRuns(automationId)
            setLoaded((was) =>
                was === null
                    ? { runs: page.runs, cursor: page.nextCursor }
                    : {
                          runs: mergeRuns(page.runs, was.runs),
                          cursor: was.cursor,
                      }
            )
            setError(null)
        } catch (cause) {
            setError({
                title: failureTitle.loadRunHistory,
                message: errorMessage(cause, ''),
                retry: reload,
            })
        }
    }, [automationId, listAutomationRuns])

    useEffect(() => {
        void reload()
    }, [reload, refreshKey])

    useEffect(
        () =>
            connection.subscribeEvents((event) => {
                if (rereadsAutomationRuns(event, automationId)) void reload()
            }),
        [automationId, connection, reload]
    )

    useOnReconnect(
        useCallback(() => {
            setError(null)
            void reload()
        }, [reload])
    )

    async function older() {
        if (cursor === null) return
        setLoadingOlder(true)
        try {
            const page = await listAutomationRuns(automationId, { cursor })
            setLoaded((was) => ({
                runs: mergeRuns(was?.runs ?? [], page.runs),
                cursor: page.nextCursor,
            }))
            setError(null)
        } catch (cause) {
            setError({
                title: failureTitle.loadOlderRuns,
                message: errorMessage(cause, ''),
                retry: older,
            })
        } finally {
            setLoadingOlder(false)
        }
    }

    return (
        <SheetSection
            description={automationCopy.runHistory.description}
            title={automationCopy.runHistory.title}
        >
            {!live ? null : error ? (
                <Notice
                    description={error.message}
                    title={error.title}
                    tone="destructive"
                >
                    <RetryButton onRetry={error.retry} />
                </Notice>
            ) : runs === null ? (
                <Reading label="Reading the run history…" />
            ) : null}
            {runs?.length === 0 ? (
                <Text className="text-muted-foreground text-sm">
                    {automationCopy.runHistory.empty}
                </Text>
            ) : null}
            {(runs ?? []).map((run) => (
                <View
                    className="gap-1 border-border border-b pb-3"
                    key={run.id}
                >
                    <Text className="font-medium text-sm">
                        {runResultText(run)}
                    </Text>
                    <Text className="text-muted-foreground text-xs">
                        {instantText(run.ranAt ?? run.dueAt, timezone)}
                    </Text>
                    <Text className="text-muted-foreground text-xs">
                        {startedByText(run.startedBy, automation.triggers)}
                    </Text>
                    {run.actions.map((action) => (
                        <Text
                            className="text-muted-foreground text-xs"
                            key={action.position}
                        >
                            {action.deviceName}:{' '}
                            {commandOutcomeText(
                                action.outcome,
                                action.errorCode
                            )}
                        </Text>
                    ))}
                </View>
            ))}
            {cursor !== null ? (
                <View className="flex-row">
                    <Button
                        busy={loadingOlder}
                        disabled={loadingOlder || !live}
                        onPress={() => void older()}
                        title={
                            loadingOlder
                                ? automationCopy.runHistory.older.busy
                                : automationCopy.runHistory.older.action
                        }
                        variant="outline"
                    />
                </View>
            ) : null}
        </SheetSection>
    )
}
