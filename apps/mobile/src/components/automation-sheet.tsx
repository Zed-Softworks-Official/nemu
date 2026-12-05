import { useController, useControllerFeature } from '@nemu/controller'
import {
    actionText,
    commandOutcomeText,
    conditionText,
    instantText,
    needsAttentionText,
    runResultText,
    startedByText,
    triggerText,
} from '@nemu/controller/automation-text'
import type { Automation, AutomationRun } from '@nemu/protocol'
import { useCallback, useEffect, useState } from 'react'
import { View } from 'react-native'

import { AutomationEditor } from '~/components/automation-editor'
import {
    ControllerSheet,
    SheetSection,
    useControllerSheet,
} from '~/components/controller-sheet'
import { NativeToggle } from '~/components/native-toggle'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { useHomeTimeAndPlace } from '~/components/use-home-time-and-place'
import { errorMessage } from '~/lib/connection'

/**
 * One Automation (NEM-421): what it does, who made it, enable or disable,
 * Run now, edit, delete, and its run history. Follows pushes, so a change
 * made on another phone or by a run shows at once.
 */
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
                {null}
            </ControllerSheet>
        )
    }
    if (!supported) {
        return (
            <ControllerSheet onClose={onClose} title="Automation">
                <Text className="text-muted-foreground">
                    This Controller doesn’t run Automations yet. Update it to
                    use them.
                </Text>
            </ControllerSheet>
        )
    }
    return <AutomationDetails automationId={automationId} onClose={onClose} />
}

type Loaded =
    | { state: 'loading' }
    | { state: 'gone' }
    | { state: 'failed'; error: string }
    | { state: 'loaded'; automation: Automation }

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
            setLoaded(
                (cause as { code?: string }).code === 'automation_not_found'
                    ? { state: 'gone' }
                    : {
                          state: 'failed',
                          error: errorMessage(
                              cause,
                              'Could not read the Automation.'
                          ),
                      }
            )
        }
    }, [automationId, getAutomation])

    useEffect(() => {
        void refresh()
        return connection.subscribeEvents((event) => {
            // Core dropped some pushes (NEM-440): read it again.
            if (event.type === 'homeEventsMissed') {
                void refresh()
                return
            }
            if (
                event.type !== 'automationChanged' ||
                event.automationId !== automationId
            ) {
                return
            }
            if (event.change === 'deleted') setLoaded({ state: 'gone' })
            else void refresh()
        })
    }, [automationId, connection, refresh])

    return { loaded, setLoaded }
}

function AutomationDetails({
    automationId,
    onClose,
}: {
    automationId: string
    onClose: () => void
}) {
    const { loaded, setLoaded } = useAutomation(automationId)
    const [editing, setEditing] = useState(false)
    // While editing, the editor stays open even if the Automation is
    // deleted, so it can say so instead of vanishing.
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
                    <Text className="text-muted-foreground">
                        This Automation was deleted.
                    </Text>
                ) : loaded.state === 'failed' ? (
                    <Text
                        accessibilityRole="alert"
                        className="text-destructive"
                    >
                        {loaded.error}
                    </Text>
                ) : null}
            </ControllerSheet>
        )
    }
    const { automation } = loaded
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
            />
        </ControllerSheet>
    )
}

function Overview({
    automation,
    onChanged,
    onEdit,
    onClose,
}: {
    automation: Automation
    onChanged: (automation: Automation) => void
    onEdit: () => void
    onClose: () => void
}) {
    const { setAutomationEnabled, runAutomationNow, deleteAutomation } =
        useController()
    const { reachable } = useControllerSheet()
    const { loaded: home } = useHomeTimeAndPlace()
    const timezone = home?.timezone.timezone ?? null
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [confirmDelete, setConfirmDelete] = useState(false)
    const [ranNow, setRanNow] = useState(0)

    async function run(work: () => Promise<void>) {
        setBusy(true)
        setError(null)
        try {
            await work()
        } catch (cause) {
            setError(errorMessage(cause, 'That did not work.'))
        } finally {
            setBusy(false)
        }
    }

    const disabled = busy || !reachable

    return (
        <>
            {automation.needsAttention ? (
                <View
                    accessibilityRole="alert"
                    className="gap-1 rounded-sm border border-destructive/40 bg-destructive/10 p-4"
                >
                    <Text className="text-foreground text-sm">
                        {needsAttentionText(automation.needsAttention)}
                    </Text>
                </View>
            ) : null}
            <View className="min-h-11 flex-row items-center justify-between gap-3">
                <Text className="text-foreground">Enabled</Text>
                <NativeToggle
                    disabled={disabled}
                    label="Enabled"
                    onValueChange={(enabled) =>
                        void run(async () => {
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
            <View className="flex-row flex-wrap gap-3">
                <Button
                    disabled={disabled}
                    onPress={() =>
                        void run(async () => {
                            await runAutomationNow(automation.id)
                            setRanNow((count) => count + 1)
                        })
                    }
                    title="Run now"
                />
                <Button
                    disabled={disabled}
                    onPress={onEdit}
                    title="Edit"
                    variant="outline"
                />
                <Button
                    disabled={disabled}
                    onPress={() => setConfirmDelete(true)}
                    title="Delete Automation"
                    variant="destructive"
                />
            </View>
            {confirmDelete ? (
                <View className="gap-3 rounded-sm border border-border p-4">
                    <Text className="font-medium text-foreground">
                        Delete {automation.name}?
                    </Text>
                    <Text className="text-muted-foreground text-sm">
                        Its run history goes too.
                    </Text>
                    <View className="flex-row gap-3">
                        <Button
                            disabled={disabled}
                            onPress={() =>
                                void run(async () => {
                                    await deleteAutomation(automation.id)
                                    onClose()
                                })
                            }
                            title="Delete"
                            variant="destructive"
                        />
                        <Button
                            onPress={() => setConfirmDelete(false)}
                            title="Cancel"
                            variant="ghost"
                        />
                    </View>
                </View>
            ) : null}
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
            <SheetSection title="When">
                {automation.triggers.map((trigger) => (
                    <Text className="text-foreground" key={trigger.id}>
                        {triggerText(trigger)}
                    </Text>
                ))}
            </SheetSection>
            {automation.conditions.length > 0 ? (
                <SheetSection title="Only if">
                    {automation.conditions.map((condition, index) => (
                        <Text
                            className="text-foreground"
                            // Conditions have no ids; their order is fixed.
                            key={`${condition.kind}-${index}`}
                        >
                            {conditionText(condition)}
                        </Text>
                    ))}
                </SheetSection>
            ) : null}
            <SheetSection title="Then">
                {automation.actions.map((action, index) => (
                    <Text
                        className="text-foreground"
                        key={`${action.deviceId}-${index}`}
                    >
                        {actionText(action)}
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

/** Newer runs first, each run once, the fresher copy winning. */
function mergeRuns(
    fresh: readonly AutomationRun[],
    older: readonly AutomationRun[]
): AutomationRun[] {
    const seen = new Set(fresh.map((run) => run.id))
    return [...fresh, ...older.filter((run) => !seen.has(run.id))]
}

type Runs = { runs: AutomationRun[]; cursor: string | null }

/**
 * Newest runs first, a page at a time. A finished run reads the first page
 * again and adds it on top, keeping older pages already shown.
 */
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
    const [error, setError] = useState<string | null>(null)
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
            setError(errorMessage(cause, 'Could not read the run history.'))
        }
    }, [automationId, listAutomationRuns])

    useEffect(() => {
        void reload()
    }, [reload, refreshKey])

    useEffect(
        () =>
            connection.subscribeEvents((event) => {
                if (
                    event.type === 'homeEventsMissed' ||
                    (event.type === 'automationRunFinished' &&
                        event.automationId === automationId)
                ) {
                    void reload()
                }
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
        } catch (cause) {
            setError(errorMessage(cause, 'Could not read older runs.'))
        }
    }

    return (
        <SheetSection title="Run history">
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
            {runs?.length === 0 ? (
                <Text className="text-muted-foreground">No runs yet.</Text>
            ) : null}
            {(runs ?? []).map((run) => (
                <View
                    className="gap-1 border-border border-b pb-3"
                    key={run.id}
                >
                    <View className="flex-row justify-between gap-3">
                        <Text className="min-w-0 flex-1 text-foreground">
                            {instantText(run.dueAt, timezone)}
                        </Text>
                        <Text className="text-foreground">
                            {runResultText(run)}
                        </Text>
                    </View>
                    <Text className="text-muted-foreground text-sm">
                        {startedByText(run.startedBy, automation.triggers)}
                    </Text>
                    {run.actions.map((action) => (
                        <Text
                            className="text-muted-foreground text-sm"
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
