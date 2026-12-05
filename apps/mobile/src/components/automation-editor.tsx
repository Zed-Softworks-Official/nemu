import { useController } from '@nemu/controller'
import {
    type AutomationContext,
    automationProblems,
    fieldsByDevice,
    observableFields,
    refusalText,
    settableFields,
} from '@nemu/controller/automation-checks'
import { fieldLabel, WEEKDAYS } from '@nemu/controller/automation-text'
import {
    type ActionInput,
    AUTOMATION_LIMITS,
    type Automation,
    type AutomationInput,
    type ConditionInput,
    type StateField,
    type StateMatch,
    type StateValue,
    type SunEvent,
    type TimePoint,
    type TriggerInput,
    type Weekday,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, TextInput, View } from 'react-native'

import {
    ControllerSheet,
    SheetSection,
    useControllerSheet,
} from '~/components/controller-sheet'
import { useHomeControl } from '~/components/home-control'
import { NativePicker } from '~/components/native-picker'
import { NativeTimeField } from '~/components/native-time-field'
import { NativeToggle } from '~/components/native-toggle'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { useHomeTimeAndPlace } from '~/components/use-home-time-and-place'
import { colors } from '~/constants/colors'
import {
    conditionKinds,
    draftFrom,
    firstValue,
    newAction,
    newCondition,
    newStatePart,
    newTrigger,
    triggerKinds,
    withActionField,
} from '~/lib/automation-draft'
import { errorMessage } from '~/lib/connection'

const TRIGGER_KIND_LABELS: Record<TriggerInput['kind'], string> = {
    time: 'At a time',
    oneOff: 'Once',
    sun: 'Sunrise or sunset',
    state: 'Device state',
}

const CONDITION_KIND_LABELS: Record<ConditionInput['kind'], string> = {
    timeWindow: 'Between times',
    weekdays: 'On days',
    state: 'Device state',
}

/**
 * Creates or replaces an Automation (NEM-421). It offers only what the
 * Home and its Devices allow (times once the Home timezone is set, sunrise
 * and sunset once the Home location is, fields each Device reports or
 * accepts) and lists every problem before it lets you save.
 */
export function AutomationEditor({
    automation,
    onCancel,
    onSaved,
}: {
    automation?: Automation
    onCancel: () => void
    onSaved: (automation: Automation) => void
}) {
    return (
        <ControllerSheet
            onClose={onCancel}
            title={automation ? `Edit ${automation.name}` : 'New Automation'}
        >
            <EditorLoader automation={automation} onSaved={onSaved} />
        </ControllerSheet>
    )
}

function EditorLoader({
    automation,
    onSaved,
}: {
    automation?: Automation
    onSaved: (automation: Automation) => void
}) {
    const { listDeviceStateFields } = useController()
    const { loaded: home, error: homeError } = useHomeTimeAndPlace()
    const deviceName = useDeviceName(automation)
    const [fields, setFields] = useState<Map<string, StateField[]> | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let current = true
        listDeviceStateFields().then(
            (devices) => {
                if (current) setFields(fieldsByDevice(devices))
            },
            (cause) => {
                if (current) {
                    setError(
                        errorMessage(cause, 'Could not read what Devices do.')
                    )
                }
            }
        )
        return () => {
            current = false
        }
    }, [listDeviceStateFields])

    const failed = error ?? homeError
    if (failed) {
        return (
            <Text accessibilityRole="alert" className="text-destructive">
                {failed}
            </Text>
        )
    }
    if (!fields || !home) return null
    return (
        <EditorForm
            automation={automation}
            context={{
                timezone: home.timezone.timezone,
                hasLocation: home.location !== null,
                fields,
                deviceName,
            }}
            onSaved={onSaved}
        />
    )
}

/**
 * Whether the Automation being edited was changed or deleted by someone
 * else since the editor opened. Set `ownSave` before saving: pushes after
 * that are this editor's own.
 */
function useEditConflict(automationId: string | undefined) {
    const { connection } = useController()
    const [conflict, setConflict] = useState<'changed' | 'deleted' | null>(null)
    const ownSave = useRef(false)
    useEffect(
        () =>
            connection.subscribeEvents((event) => {
                if (
                    event.type !== 'automationChanged' ||
                    event.automationId !== automationId ||
                    ownSave.current
                ) {
                    return
                }
                setConflict(event.change === 'deleted' ? 'deleted' : 'changed')
            }),
        [automationId, connection]
    )
    return { conflict, ownSave }
}

function replaceAt<T>(list: readonly T[], index: number, value: T): T[] {
    return list.map((item, at) => (at === index ? value : item))
}

function removeAt<T>(list: readonly T[], index: number): T[] {
    return list.filter((_, at) => at !== index)
}

function EditorForm({
    automation,
    context,
    onSaved,
}: {
    automation?: Automation
    context: AutomationContext
    onSaved: (automation: Automation) => void
}) {
    const { createAutomation, updateAutomation } = useController()
    const { reachable } = useControllerSheet()
    const [draft, setDraft] = useState<AutomationInput>(() =>
        draftFrom(automation, context)
    )
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const { conflict, ownSave } = useEditConflict(automation?.id)
    const problems = useMemo(
        () => automationProblems(draft, context),
        [draft, context]
    )
    const change = (next: Partial<AutomationInput>) =>
        setDraft((was) => ({ ...was, ...next }))

    async function save() {
        if (conflict === 'deleted') return
        setBusy(true)
        setError(null)
        ownSave.current = true
        try {
            const input = { ...draft, name: draft.name.trim() }
            onSaved(
                automation
                    ? await updateAutomation(automation.id, input)
                    : await createAutomation(input)
            )
        } catch (cause) {
            ownSave.current = false
            setError(refusalText(cause, context))
        } finally {
            setBusy(false)
        }
    }

    const disabled = busy || !reachable
    const { triggers, conditions, actions } = draft

    return (
        <>
            <View className="gap-1">
                <Text className="text-muted-foreground text-sm">Name</Text>
                <TextInput
                    accessibilityLabel="Name"
                    className="h-11 rounded-sm border border-border px-3 text-foreground"
                    editable={!busy}
                    maxLength={100}
                    onChangeText={(name) => change({ name })}
                    placeholder="e.g. Porch light at sunset"
                    placeholderTextColor={colors.mutedForeground}
                    value={draft.name}
                />
            </View>
            <View className="min-h-11 flex-row items-center justify-between gap-3">
                <Text className="text-foreground">Enabled</Text>
                <NativeToggle
                    disabled={busy}
                    label="Enabled"
                    onValueChange={(enabled) => change({ enabled })}
                    value={draft.enabled}
                />
            </View>
            <View className="gap-1">
                {context.timezone ? (
                    <Text className="text-muted-foreground text-sm">
                        Times are in {context.timezone}.
                    </Text>
                ) : (
                    <Text className="text-muted-foreground text-sm">
                        Set the Home timezone in Settings to use times and days.
                    </Text>
                )}
                {context.timezone && !context.hasLocation ? (
                    <Text className="text-muted-foreground text-sm">
                        Set the Home location in Settings to use sunrise and
                        sunset.
                    </Text>
                ) : null}
            </View>

            <SheetSection title="When">
                {triggers.map((trigger, index) => (
                    <TriggerCard
                        context={context}
                        disabled={busy}
                        // Triggers keep their ids; new ones go by position.
                        key={trigger.id ?? `new-${index}`}
                        number={index + 1}
                        onChange={(next) =>
                            change({
                                triggers: replaceAt(triggers, index, next),
                            })
                        }
                        onRemove={() =>
                            change({ triggers: removeAt(triggers, index) })
                        }
                        trigger={trigger}
                    />
                ))}
                <AddButton
                    count={triggers.length}
                    disabled={busy}
                    limit={AUTOMATION_LIMITS.triggers}
                    noun="trigger"
                    onAdd={() =>
                        change({
                            triggers: [
                                ...triggers,
                                newTrigger(
                                    triggerKinds(context)[0] ?? 'state',
                                    context
                                ),
                            ],
                        })
                    }
                />
            </SheetSection>

            <SheetSection title="Only if">
                {conditions.length === 0 ? (
                    <Text className="text-muted-foreground text-sm">
                        Runs whenever a trigger fires.
                    </Text>
                ) : null}
                {conditions.map((condition, index) => (
                    <ConditionCard
                        condition={condition}
                        context={context}
                        disabled={busy}
                        key={index}
                        number={index + 1}
                        onChange={(next) =>
                            change({
                                conditions: replaceAt(conditions, index, next),
                            })
                        }
                        onRemove={() =>
                            change({ conditions: removeAt(conditions, index) })
                        }
                    />
                ))}
                <AddButton
                    count={conditions.length}
                    disabled={busy}
                    limit={AUTOMATION_LIMITS.conditions}
                    noun="condition"
                    onAdd={() =>
                        change({
                            conditions: [
                                ...conditions,
                                newCondition(
                                    conditionKinds(context)[0] ?? 'state',
                                    context
                                ),
                            ],
                        })
                    }
                />
            </SheetSection>

            <SheetSection title="Then">
                {actions.map((action, index) => (
                    <ActionCard
                        action={action}
                        context={context}
                        disabled={busy}
                        key={index}
                        number={index + 1}
                        onChange={(next) =>
                            change({ actions: replaceAt(actions, index, next) })
                        }
                        onRemove={() =>
                            change({ actions: removeAt(actions, index) })
                        }
                    />
                ))}
                <AddButton
                    count={actions.length}
                    disabled={busy}
                    limit={AUTOMATION_LIMITS.actions}
                    noun="action"
                    onAdd={() =>
                        change({ actions: [...actions, newAction(context)] })
                    }
                />
            </SheetSection>

            <Text className="text-muted-foreground text-sm">
                Up to {AUTOMATION_LIMITS.conditions} conditions and{' '}
                {AUTOMATION_LIMITS.actions} actions. A Home can have{' '}
                {AUTOMATION_LIMITS.automations} Automations.
            </Text>

            {problems.length > 0 ? (
                <View className="gap-2 rounded-sm border border-warning/40 bg-warning/10 p-4">
                    <Text className="font-medium text-foreground">
                        Before you save
                    </Text>
                    <View
                        accessibilityLabel="Before you save"
                        className="gap-1"
                    >
                        {problems.map((problem) => (
                            <Text
                                className="text-muted-foreground text-sm"
                                key={problem}
                            >
                                {problem}
                            </Text>
                        ))}
                    </View>
                </View>
            ) : null}
            {conflict ? (
                <Text accessibilityRole="alert" className="text-foreground">
                    {conflict === 'deleted'
                        ? 'Someone deleted this Automation since you opened it, so it can’t be saved.'
                        : 'Someone changed this Automation since you opened it. Saving replaces their changes.'}
                </Text>
            ) : null}
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
            <View className="flex-row">
                <Button
                    disabled={
                        disabled ||
                        problems.length > 0 ||
                        conflict === 'deleted'
                    }
                    onPress={() => void save()}
                    title={automation ? 'Save Automation' : 'Create Automation'}
                />
            </View>
        </>
    )
}

function AddButton({
    noun,
    count,
    limit,
    disabled,
    onAdd,
}: {
    noun: string
    count: number
    limit: number
    disabled: boolean
    onAdd: () => void
}) {
    const full = count >= limit
    return (
        <View className="gap-2">
            <View className="flex-row">
                <Button
                    disabled={disabled || full}
                    onPress={onAdd}
                    title={`Add ${noun}`}
                    variant="outline"
                />
            </View>
            {full ? (
                <Text className="text-muted-foreground text-sm">
                    An Automation can have up to {limit} {noun}s.
                </Text>
            ) : null}
        </View>
    )
}

/** One numbered trigger, condition or action, with its Remove button. */
function PartCard({
    label,
    removeLabel,
    disabled,
    onRemove,
    children,
}: {
    label: string
    removeLabel: string
    disabled: boolean
    onRemove: () => void
    children: React.ReactNode
}) {
    return (
        <View
            accessibilityLabel={label}
            className="gap-3 rounded-sm border border-border p-4"
        >
            <View className="flex-row items-center justify-between">
                <Text className="font-medium text-foreground">{label}</Text>
                <Button
                    accessibilityLabel={removeLabel}
                    disabled={disabled}
                    onPress={onRemove}
                    size="sm"
                    title="Remove"
                    variant="ghost"
                />
            </View>
            {children}
        </View>
    )
}

/** With the current kind kept on offer, so an old one still shows. */
function kindOptions<K extends string>(
    allowed: readonly K[],
    current: K,
    labels: Record<K, string>
) {
    const kinds = allowed.includes(current) ? allowed : [...allowed, current]
    return kinds.map((kind) => ({ value: kind, label: labels[kind] }))
}

function TriggerCard({
    trigger,
    number,
    context,
    disabled,
    onChange,
    onRemove,
}: {
    trigger: TriggerInput
    number: number
    context: AutomationContext
    disabled: boolean
    onChange: (trigger: TriggerInput) => void
    onRemove: () => void
}) {
    return (
        <PartCard
            disabled={disabled}
            label={`Trigger ${number}`}
            onRemove={onRemove}
            removeLabel={`Remove trigger ${number}`}
        >
            <NativePicker
                disabled={disabled}
                label="Type"
                onChange={(kind) =>
                    // A new kind is a new trigger, with a new id and history.
                    onChange(newTrigger(kind as TriggerInput['kind'], context))
                }
                options={kindOptions(
                    triggerKinds(context),
                    trigger.kind,
                    TRIGGER_KIND_LABELS
                )}
                selected={trigger.kind}
            />
            {trigger.kind === 'time' ? (
                <>
                    <NativeTimeField
                        disabled={disabled}
                        label="Time"
                        mode="time"
                        onChange={(time) => onChange({ ...trigger, time })}
                        value={trigger.time}
                    />
                    <WeekdayChips
                        disabled={disabled}
                        onChange={(weekdays) =>
                            onChange({ ...trigger, weekdays })
                        }
                        selected={trigger.weekdays}
                    />
                </>
            ) : null}
            {trigger.kind === 'oneOff' ? (
                <View className="flex-row gap-3">
                    <NativeTimeField
                        disabled={disabled}
                        label="Date"
                        mode="date"
                        onChange={(date) => onChange({ ...trigger, date })}
                        value={trigger.date}
                    />
                    <NativeTimeField
                        disabled={disabled}
                        label="Time"
                        mode="time"
                        onChange={(time) => onChange({ ...trigger, time })}
                        value={trigger.time}
                    />
                </View>
            ) : null}
            {trigger.kind === 'sun' ? (
                <SunFields
                    disabled={disabled}
                    event={trigger.event}
                    offsetMinutes={trigger.offsetMinutes}
                    onChange={(sun) => onChange({ ...trigger, ...sun })}
                    prefix=""
                />
            ) : null}
            {trigger.kind === 'state' ? (
                <>
                    <StatePartFields
                        context={context}
                        disabled={disabled}
                        onChange={(part) => onChange({ ...trigger, ...part })}
                        part={trigger}
                    />
                    <NumberField
                        disabled={disabled}
                        label="For minutes"
                        onChange={(holdMinutes) =>
                            onChange({ ...trigger, holdMinutes })
                        }
                        optional
                        placeholder="At once"
                        value={trigger.holdMinutes ?? null}
                    />
                </>
            ) : null}
        </PartCard>
    )
}

function ConditionCard({
    condition,
    number,
    context,
    disabled,
    onChange,
    onRemove,
}: {
    condition: ConditionInput
    number: number
    context: AutomationContext
    disabled: boolean
    onChange: (condition: ConditionInput) => void
    onRemove: () => void
}) {
    return (
        <PartCard
            disabled={disabled}
            label={`Condition ${number}`}
            onRemove={onRemove}
            removeLabel={`Remove condition ${number}`}
        >
            <NativePicker
                disabled={disabled}
                label="Type"
                onChange={(kind) =>
                    onChange(
                        newCondition(kind as ConditionInput['kind'], context)
                    )
                }
                options={kindOptions(
                    conditionKinds(context),
                    condition.kind,
                    CONDITION_KIND_LABELS
                )}
                selected={condition.kind}
            />
            {condition.kind === 'timeWindow' ? (
                <>
                    <TimePointFields
                        context={context}
                        disabled={disabled}
                        onChange={(start) => onChange({ ...condition, start })}
                        point={condition.start}
                        prefix="Start"
                        title="Starts at"
                    />
                    <TimePointFields
                        context={context}
                        disabled={disabled}
                        onChange={(end) => onChange({ ...condition, end })}
                        point={condition.end}
                        prefix="End"
                        title="Ends at"
                    />
                </>
            ) : null}
            {condition.kind === 'weekdays' ? (
                <WeekdayChips
                    disabled={disabled}
                    onChange={(weekdays) =>
                        onChange({ ...condition, weekdays })
                    }
                    selected={condition.weekdays}
                />
            ) : null}
            {condition.kind === 'state' ? (
                <StatePartFields
                    context={context}
                    disabled={disabled}
                    onChange={(part) => onChange({ ...condition, ...part })}
                    part={condition}
                />
            ) : null}
        </PartCard>
    )
}

function TimePointFields({
    point,
    title,
    prefix,
    context,
    disabled,
    onChange,
}: {
    point: TimePoint
    title: string
    prefix: string
    context: AutomationContext
    disabled: boolean
    onChange: (point: TimePoint) => void
}) {
    const selected = point.kind === 'time' ? 'time' : point.event
    const choices = [
        { value: 'time', label: 'A time' },
        ...(context.hasLocation || point.kind === 'sun'
            ? [
                  { value: 'sunrise', label: 'Sunrise' },
                  { value: 'sunset', label: 'Sunset' },
              ]
            : []),
    ]
    return (
        <View className="gap-3">
            <NativePicker
                disabled={disabled}
                label={title}
                onChange={(value) =>
                    onChange(
                        value === 'time'
                            ? { kind: 'time', time: '22:00' }
                            : {
                                  kind: 'sun',
                                  event: value as SunEvent,
                                  offsetMinutes:
                                      point.kind === 'sun'
                                          ? point.offsetMinutes
                                          : 0,
                              }
                    )
                }
                options={choices}
                selected={selected}
            />
            {point.kind === 'time' ? (
                <NativeTimeField
                    disabled={disabled}
                    label={`${prefix} time`}
                    mode="time"
                    onChange={(time) => onChange({ kind: 'time', time })}
                    value={point.time}
                />
            ) : (
                <SunOffset
                    disabled={disabled}
                    offsetMinutes={point.offsetMinutes}
                    onChange={(offsetMinutes) =>
                        onChange({ ...point, offsetMinutes })
                    }
                    prefix={`${prefix} `}
                />
            )}
        </View>
    )
}

function SunFields({
    event,
    offsetMinutes,
    prefix,
    disabled,
    onChange,
}: {
    event: SunEvent
    offsetMinutes: number
    prefix: string
    disabled: boolean
    onChange: (sun: { event: SunEvent; offsetMinutes: number }) => void
}) {
    return (
        <>
            <NativePicker
                disabled={disabled}
                label="Event"
                onChange={(next) =>
                    onChange({ event: next as SunEvent, offsetMinutes })
                }
                options={[
                    { value: 'sunrise', label: 'Sunrise' },
                    { value: 'sunset', label: 'Sunset' },
                ]}
                selected={event}
            />
            <SunOffset
                disabled={disabled}
                offsetMinutes={offsetMinutes}
                onChange={(next) => onChange({ event, offsetMinutes: next })}
                prefix={prefix}
            />
        </>
    )
}

type Direction = 'at' | 'before' | 'after'

/** "At", or so many minutes before or after the sun event. */
function SunOffset({
    offsetMinutes,
    prefix,
    disabled,
    onChange,
}: {
    offsetMinutes: number
    prefix: string
    disabled: boolean
    onChange: (offsetMinutes: number) => void
}) {
    // Kept apart from the number so "Before" holds while the minutes are 0.
    const [direction, setDirection] = useState<Direction>(
        offsetMinutes < 0 ? 'before' : offsetMinutes > 0 ? 'after' : 'at'
    )
    const minutes = Math.abs(offsetMinutes)
    const signed = (to: Direction, value: number) =>
        to === 'at' ? 0 : to === 'before' ? -value : value
    return (
        <>
            <NativePicker
                disabled={disabled}
                label={prefix ? `${prefix.trim()} offset` : 'When'}
                onChange={(next) => {
                    setDirection(next as Direction)
                    onChange(signed(next as Direction, minutes))
                }}
                options={[
                    { value: 'at', label: 'At' },
                    { value: 'before', label: 'Before' },
                    { value: 'after', label: 'After' },
                ]}
                selected={direction}
            />
            {direction === 'at' ? null : (
                <NumberField
                    disabled={disabled}
                    label={prefix ? `${prefix.trim()} minutes` : 'Minutes'}
                    onChange={(value) =>
                        onChange(signed(direction, value ?? Number.NaN))
                    }
                    value={minutes}
                />
            )}
        </>
    )
}

function WeekdayChips({
    selected,
    disabled,
    onChange,
}: {
    selected: readonly Weekday[]
    disabled: boolean
    onChange: (weekdays: Weekday[]) => void
}) {
    return (
        <View className="flex-row flex-wrap gap-2">
            {WEEKDAYS.map((day) => {
                const on = selected.includes(day.value)
                return (
                    <Pressable
                        accessibilityLabel={day.label}
                        accessibilityRole="button"
                        accessibilityState={{ selected: on, disabled }}
                        className={cn(
                            'h-9 justify-center rounded-sm border px-3',
                            on
                                ? 'border-primary bg-primary/10'
                                : 'border-border',
                            disabled && 'opacity-50'
                        )}
                        disabled={disabled}
                        key={day.value}
                        onPress={() =>
                            onChange(
                                on
                                    ? selected.filter((d) => d !== day.value)
                                    : WEEKDAYS.map((d) => d.value).filter(
                                          (d) =>
                                              d === day.value ||
                                              selected.includes(d)
                                      )
                            )
                        }
                    >
                        <Text className="text-foreground text-sm">
                            {day.label}
                        </Text>
                    </Pressable>
                )
            })}
        </View>
    )
}

/**
 * A number typed as text. What isn't a number yet is passed on as `NaN`
 * (or `null` when `optional` and empty) for the editor to point out.
 */
function NumberField({
    label,
    value,
    optional,
    placeholder,
    disabled,
    onChange,
}: {
    label: string
    value: number | null
    optional?: boolean
    placeholder?: string
    disabled: boolean
    onChange: (value: number | null) => void
}) {
    const shown = value === null || Number.isNaN(value) ? '' : String(value)
    const [text, setText] = useState(shown)
    // A value set from elsewhere (a new field, say) replaces what was typed.
    useEffect(() => {
        setText((was) =>
            Number(was) === value || (was === '' && shown === '') ? was : shown
        )
    }, [value, shown])
    return (
        <View className="min-w-0 flex-1 gap-1">
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <TextInput
                accessibilityLabel={label}
                className={cn(
                    'h-11 rounded-sm border border-border px-3 text-foreground',
                    disabled && 'opacity-50'
                )}
                editable={!disabled}
                keyboardType="numbers-and-punctuation"
                onChangeText={(next) => {
                    setText(next)
                    const trimmed = next.trim()
                    onChange(
                        trimmed === ''
                            ? optional
                                ? null
                                : Number.NaN
                            : Number(trimmed)
                    )
                }}
                placeholder={placeholder}
                placeholderTextColor={colors.mutedForeground}
                value={text}
            />
        </View>
    )
}

/** A Device's name; one since removed keeps the name the Automation has. */
function useDeviceName(automation?: Automation): (deviceId: string) => string {
    const { devices } = useHomeControl()
    return (deviceId) => {
        const named = devices?.find((device) => device.id === deviceId)?.name
        if (named) return named
        const part = [
            ...(automation?.triggers ?? []),
            ...(automation?.conditions ?? []),
            ...(automation?.actions ?? []),
        ].find((part) => 'deviceId' in part && part.deviceId === deviceId)
        return part && 'deviceName' in part ? part.deviceName : 'A Device'
    }
}

const MATCH_LABELS = { equals: 'Equal to', above: 'Above', below: 'Below' }

/** The Device, field, comparison and value a trigger or condition watches. */
function StatePartFields({
    part,
    context,
    disabled,
    onChange,
}: {
    part: { deviceId: string; field: string; match: StateMatch }
    context: AutomationContext
    disabled: boolean
    onChange: (part: {
        deviceId: string
        field: string
        match: StateMatch
    }) => void
}) {
    const name = context.deviceName
    const devices = [...context.fields.keys()].filter(
        (id) => observableFields(context, id).length > 0
    )
    const fields = observableFields(context, part.deviceId)
    const field = fields.find((f) => f.name === part.field)
    const numeric = field?.value.kind === 'numeric'
    const matchKinds = numeric
        ? (['equals', 'above', 'below'] as const)
        : (['equals'] as const)
    const { match } = part

    return (
        <>
            <NativePicker
                disabled={disabled}
                label="Device"
                onChange={(deviceId) =>
                    onChange(newStatePart(context, deviceId))
                }
                options={devices.map((id) => ({ value: id, label: name(id) }))}
                selected={part.deviceId}
            />
            <NativePicker
                disabled={disabled}
                label="Field"
                onChange={(next) => {
                    const chosen = fields.find((f) => f.name === next)
                    onChange({
                        ...part,
                        field: next,
                        match: {
                            kind: 'equals',
                            value: chosen ? firstValue(chosen) : '',
                        },
                    })
                }}
                options={fields.map((f) => ({
                    value: f.name,
                    label: fieldLabel(f.name),
                }))}
                selected={part.field}
            />
            <NativePicker
                disabled={disabled}
                label="Is"
                onChange={(kind) => {
                    const number =
                        match.kind === 'equals'
                            ? typeof match.value === 'number'
                                ? match.value
                                : 0
                            : match.threshold
                    onChange({
                        ...part,
                        match:
                            kind === 'equals'
                                ? { kind: 'equals', value: number }
                                : {
                                      kind: kind as 'above' | 'below',
                                      threshold: number,
                                  },
                    })
                }}
                options={matchKinds.map((kind) => ({
                    value: kind,
                    label: MATCH_LABELS[kind],
                }))}
                selected={match.kind}
            />
            {field ? (
                match.kind === 'equals' ? (
                    <ValueField
                        disabled={disabled}
                        field={field}
                        label="Value"
                        onChange={(value) =>
                            onChange({
                                ...part,
                                match: { kind: 'equals', value },
                            })
                        }
                        value={match.value}
                    />
                ) : (
                    <NumberField
                        disabled={disabled}
                        label="Value"
                        onChange={(threshold) =>
                            onChange({
                                ...part,
                                match: {
                                    kind: match.kind,
                                    threshold: threshold ?? Number.NaN,
                                },
                            })
                        }
                        value={match.threshold}
                    />
                )
            ) : null}
        </>
    )
}

/** A value a field can take: a choice for on/off and lists, else a number. */
function ValueField({
    field,
    label,
    value,
    disabled,
    onChange,
}: {
    field: StateField
    label: string
    value: unknown
    disabled: boolean
    onChange: (value: StateValue) => void
}) {
    const kind = field.value
    if (kind.kind === 'numeric') {
        const range = kind.range
        return (
            <NumberField
                disabled={disabled}
                label={label}
                onChange={(next) => onChange(next ?? Number.NaN)}
                placeholder={
                    range
                        ? `${range.min}–${range.max}${kind.unit ? ` ${kind.unit}` : ''}`
                        : kind.unit
                }
                value={typeof value === 'number' ? value : Number.NaN}
            />
        )
    }
    const choices =
        kind.kind === 'boolean'
            ? [
                  { value: 'true', label: 'true' },
                  { value: 'false', label: 'false' },
              ]
            : kind.values.map((v) => ({ value: v, label: v }))
    return (
        <NativePicker
            disabled={disabled}
            label={label}
            onChange={(next) =>
                onChange(kind.kind === 'boolean' ? next === 'true' : next)
            }
            options={choices}
            selected={String(value)}
        />
    )
}

/** One Device and the fields this action sets on it. */
function ActionCard({
    action,
    number,
    context,
    disabled,
    onChange,
    onRemove,
}: {
    action: ActionInput
    number: number
    context: AutomationContext
    disabled: boolean
    onChange: (action: ActionInput) => void
    onRemove: () => void
}) {
    const name = context.deviceName
    const devices = [...context.fields.keys()].filter(
        (id) => settableFields(context, id).length > 0
    )
    const setField = (field: string, value: unknown) =>
        onChange({
            ...action,
            payload: withActionField(action.payload, field, value),
        })
    return (
        <PartCard
            disabled={disabled}
            label={`Action ${number}`}
            onRemove={onRemove}
            removeLabel={`Remove action ${number}`}
        >
            <NativePicker
                disabled={disabled}
                label="Device"
                onChange={(deviceId) => onChange(newAction(context, deviceId))}
                options={devices.map((id) => ({ value: id, label: name(id) }))}
                selected={action.deviceId}
            />
            {settableFields(context, action.deviceId).map((field) => {
                const set = field.name in action.payload
                return (
                    <View className="gap-2" key={field.name}>
                        <View className="min-h-11 flex-row items-center justify-between gap-3">
                            <Text className="text-foreground">
                                Set {fieldLabel(field.name)}
                            </Text>
                            <NativeToggle
                                disabled={disabled}
                                label={`Set ${fieldLabel(field.name)}`}
                                onValueChange={(on) =>
                                    setField(
                                        field.name,
                                        on ? firstValue(field) : undefined
                                    )
                                }
                                value={set}
                            />
                        </View>
                        {set ? (
                            <ValueField
                                disabled={disabled}
                                field={field}
                                label={fieldLabel(field.name)}
                                onChange={(value) =>
                                    setField(field.name, value)
                                }
                                value={action.payload[field.name]}
                            />
                        ) : null}
                    </View>
                )
            })}
        </PartCard>
    )
}
