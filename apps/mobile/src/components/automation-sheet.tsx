import { useController, useControllerFeature } from '@nemu/controller'
import { mergeRuns } from '@nemu/controller/automation-draft'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import {
    rereadsAutomation,
    rereadsAutomationRuns,
} from '@nemu/controller/automation-pushes'
import {
    actionText,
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
import { ServerOff, TriangleAlert, Workflow } from 'lucide-react-native'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { AutomationEditor } from '~/components/automation-editor'
import {
    ControllerSheet,
    SheetSection,
    useControllerSheet,
} from '~/components/controller-sheet'
import { NativeToggle } from '~/components/native-toggle'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'

export function AutomationSheet({
    automationId,
    onClose,
}: {
    automationId: string
    onClose: () => void
}) {
    const supported = useControllerFeature('automations')
    if (supported === null) {
        return (
            <ControllerSheet onClose={onClose} title="Automation">
                <Reading label="Reading the Automation…" />
            </ControllerSheet>
        )
    }
    if (!supported) {
        return (
            <ControllerSheet onClose={onClose} title="Automation">
                <Empty
                    description="This Controller doesn’t run Automations yet. Update it to use them."
                    icon={ServerOff}
                    title="Automations aren’t available"
                />
            </ControllerSheet>
        )
    }
    return <AutomationDetails automationId={automationId} onClose={onClose} />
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

    return { loaded, setLoaded, refresh }
}

function AutomationDetails({
    automationId,
    onClose,
}: {
    automationId: string
    onClose: () => void
}) {
    const { loaded, setLoaded, refresh } = useAutomation(automationId)
    const [editing, setEditing] = useState(false)
    const [opened, setOpened] = useState<Automation | null>(null)
    const shown = loaded.state === 'loaded' ? loaded.automation : opened

    if (editing && shown) {
        return (
            <AutomationEditor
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
            <ControllerSheet onClose={onClose} title="Automation">
                {loaded.state === 'gone' ? (
                    <Empty
                        icon={Workflow}
                        title="This Automation was deleted"
                    />
                ) : loaded.state === 'failed' ? (
                    <View accessibilityRole="alert">
                        <Empty
                            description={loaded.error}
                            icon={TriangleAlert}
                            title="Couldn’t load this Automation"
                        >
                            <Button
                                onPress={() => void refresh()}
                                title="Try again"
                                variant="outline"
                            />
                        </Empty>
                    </View>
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
                onRefresh={() => void refresh()}
                refreshError={refreshError}
            />
        </ControllerSheet>
    )
}

type Action = 'enable' | 'run' | 'delete'

const FAILED: Record<Action, string> = {
    enable: 'Couldn’t change the Automation',
    run: 'Couldn’t run the Automation',
    delete: 'Couldn’t delete the Automation',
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
    onRefresh: () => void
    refreshError?: string
}) {
    const { setAutomationEnabled, runAutomationNow, deleteAutomation } =
        useController()
    const { reachable } = useControllerSheet()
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

    return (
        <>
            {stale && reachable ? (
                <Notice
                    description={`This is the last known Automation. ${refreshError}`.trim()}
                    title="Couldn’t update this Automation"
                    tone="destructive"
                >
                    <Button
                        onPress={onRefresh}
                        title="Try again"
                        variant="outline"
                    />
                </Notice>
            ) : null}
            {automation.needsAttention ? (
                <Notice
                    description={needsAttentionReason(
                        automation.needsAttention
                    )}
                    title="Needs attention"
                    tone="warning"
                />
            ) : null}
            <View className="min-h-11 flex-row items-center justify-between gap-3">
                <Text className="text-foreground text-sm">Enabled</Text>
                <NativeToggle
                    disabled={disabled}
                    label="Enabled"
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
                    onPress={() =>
                        void run('run', async () => {
                            await runAutomationNow(automation.id)
                            setRanNow((count) => count + 1)
                        })
                    }
                    title={running === 'run' ? 'Running…' : 'Run now'}
                />
                <Button
                    disabled={disabled}
                    onPress={onEdit}
                    title="Edit"
                    variant="outline"
                />
                {confirmDelete ? null : (
                    <Button
                        disabled={disabled}
                        onPress={() => setConfirmDelete(true)}
                        title="Delete Automation"
                        variant="destructive"
                    />
                )}
            </View>
            {confirmDelete ? (
                <Card className="gap-3">
                    <View className="gap-1">
                        <Text
                            accessibilityRole="header"
                            className="font-medium text-base text-foreground"
                        >
                            Delete {automation.name}?
                        </Text>
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            It stops running and its run history is deleted too,
                            for everyone in the Home.
                        </Text>
                    </View>
                    <View className="flex-row gap-2">
                        <Button
                            busy={running === 'delete'}
                            disabled={disabled}
                            onPress={() =>
                                void run('delete', async () => {
                                    await deleteAutomation(automation.id)
                                    onClose()
                                })
                            }
                            title={
                                running === 'delete' ? 'Deleting…' : 'Delete'
                            }
                            variant="destructive"
                        />
                        <Button
                            disabled={busy}
                            onPress={() => setConfirmDelete(false)}
                            title="Cancel"
                            variant="ghost"
                        />
                    </View>
                </Card>
            ) : null}
            {error ? (
                <Notice
                    description={error.message}
                    title={FAILED[error.action]}
                    tone="destructive"
                />
            ) : null}
            <SheetSection title="When">
                {automation.triggers.map((trigger) => (
                    <Text className="text-foreground text-sm" key={trigger.id}>
                        {triggerText(trigger, { fields })}
                    </Text>
                ))}
            </SheetSection>
            {automation.conditions.length > 0 ? (
                <SheetSection title="Only if">
                    {automation.conditions.map((condition, index) => (
                        <Text
                            className="text-foreground text-sm"
                            key={`${condition.kind}-${index}`}
                        >
                            {conditionText(condition, { fields })}
                        </Text>
                    ))}
                </SheetSection>
            ) : null}
            <SheetSection title="Then">
                {automation.actions.map((action, index) => (
                    <Text
                        className="text-foreground text-sm"
                        key={`${action.deviceId}-${index}`}
                    >
                        {actionText(action, { fields })}
                    </Text>
                ))}
            </SheetSection>
            <View className="gap-1">
                <Text className="text-muted-foreground text-sm">
                    Created by {automation.createdBy?.name ?? 'someone'}
                </Text>
                <Text className="text-muted-foreground text-sm">
                    Last edited by {automation.lastEditedBy?.name ?? 'someone'}
                </Text>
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
                title: 'Couldn’t read the run history',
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

    async function older() {
        if (cursor === null) return
        try {
            const page = await listAutomationRuns(automationId, { cursor })
            setLoaded((was) => ({
                runs: mergeRuns(was?.runs ?? [], page.runs),
                cursor: page.nextCursor,
            }))
            setError(null)
        } catch (cause) {
            setError({
                title: 'Couldn’t read older runs',
                message: errorMessage(cause, ''),
                retry: older,
            })
        }
    }

    return (
        <SheetSection title="Run history">
            {error ? (
                <Notice
                    description={error.message}
                    title={error.title}
                    tone="destructive"
                >
                    <Button
                        onPress={() => void error.retry()}
                        title="Try again"
                        variant="outline"
                    />
                </Notice>
            ) : runs === null ? (
                <Reading label="Reading the run history…" />
            ) : null}
            {runs?.length === 0 ? (
                <Text className="text-muted-foreground text-sm">
                    No runs yet.
                </Text>
            ) : null}
            {(runs ?? []).map((run) => (
                <View
                    className="gap-1 border-border border-b pb-3"
                    key={run.id}
                >
                    <Text className="font-medium text-foreground text-sm">
                        {runResultText(run)}
                    </Text>
                    <Text className="text-muted-foreground text-xs">
                        {instantText(run.dueAt, timezone)}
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
                        onPress={() => void older()}
                        title="Show older runs"
                        variant="outline"
                    />
                </View>
            ) : null}
        </SheetSection>
    )
}
