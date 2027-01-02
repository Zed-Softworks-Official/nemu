import { failureTitle } from '@nemu/controller'
import {
    type AutomationContext,
    observableFields,
    settableFields,
} from '@nemu/controller/automation-checks'
import {
    conditionKinds,
    type DeviceUse,
    deviceLookup,
    deviceOptions,
    firstValue,
    kindOptions,
    newAction,
    newCondition,
    newStatePart,
    newTrigger,
    removeAt,
    replaceAt,
    triggerKinds,
    windowTime,
    withActionField,
} from '@nemu/controller/automation-draft'
import {
    type SunDirection,
    useAutomationDraft,
    useStateFields,
    useSunOffset,
} from '@nemu/controller/automation-hooks'
import {
    automationCopy,
    fieldLabel,
    stateValueLabel,
    WEEKDAYS,
    withUnit,
} from '@nemu/controller/automation-text'
import { useHomeTimeAndPlace } from '@nemu/controller/home-time-and-place'
import {
    type ActionInput,
    AUTOMATION_LIMITS,
    type Automation,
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
import { Plus } from 'lucide-react-native'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'

import { SheetSection } from '~/components/controller-sheet'
import { Field } from '~/components/field'
import { useHomeControl } from '~/components/home-control'
import { NativePicker } from '~/components/native-picker'
import { NativeTimeField } from '~/components/native-time-field'
import { NativeToggle } from '~/components/native-toggle'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'
import { useLastKnown } from '~/lib/use-last-known'
import { useOnReconnect } from '~/lib/use-on-reconnect'

const {
    fields: FIELDS,
    offsets: OFFSETS,
    timePoints: TIME_POINTS,
} = automationCopy

export type AutomationEditorInputs = {
    context: AutomationContext | null
    missing: string | undefined
    failed: { title: string; error: unknown } | null
    reload: () => void
}

export function useAutomationEditorInputs(
    automation?: Automation
): AutomationEditorInputs {
    const {
        loaded: home,
        error: homeError,
        reload: readHome,
    } = useHomeTimeAndPlace()
    const read = useStateFields()
    const { reload: readFields } = read
    const { devices } = useHomeControl()
    const fields = useLastKnown(read.state === 'loaded' ? read.fields : null)
    const failed =
        read.state === 'failed'
            ? { title: failureTitle.loadDeviceFields, error: read.error }
            : homeError && !home
              ? { title: failureTitle.loadHomeTimeAndPlace, error: homeError }
              : null
    const reload = useCallback(() => {
        readFields()
        readHome()
    }, [readFields, readHome])
    useOnReconnect(reload)
    const context =
        fields !== null && home !== null
            ? {
                  timezone: home.timezone.timezone,
                  hasLocation: home.location !== null,
                  fields,
                  ...deviceLookup(devices, automation),
              }
            : null
    return {
        context,
        missing: context ? undefined : 'The Automation’s settings',
        failed,
        reload,
    }
}

export function AutomationEditor({
    automation,
    inputs: { context, failed, reload },
    onSaved,
}: {
    automation?: Automation
    inputs: AutomationEditorInputs
    onSaved: (automation: Automation) => void
}) {
    const { live } = useHomeControl()
    if (context) {
        return (
            <EditorForm
                automation={automation}
                context={context}
                onSaved={onSaved}
            />
        )
    }
    if (!live) return null
    return failed ? (
        <Empty
            description={errorMessage(failed.error, '')}
            failed
            title={failed.title}
        >
            <RetryButton onRetry={reload} />
        </Empty>
    ) : (
        <ActivityIndicator
            accessibilityLabel="Reading what the Devices can do…"
            color={colors.primary}
        />
    )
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
    const { live: reachable } = useHomeControl()
    const {
        draft,
        change,
        problems,
        conflict,
        saving: busy,
        refusal: error,
        save,
        startFromTheirs,
    } = useAutomationDraft(automation, context, onSaved)

    const disabled = busy || !reachable
    const submit = automation ? automationCopy.save : automationCopy.create
    const { triggers, conditions, actions } = draft

    return (
        <>
            <Field
                editable={!busy}
                label={automationCopy.name}
                maxLength={100}
                onChangeText={(name) => change({ name })}
                placeholder={automationCopy.namePlaceholder}
                value={draft.name}
            />
            <View className="min-h-12 flex-row items-center justify-between gap-3">
                <Text className="text-foreground text-sm">
                    {automationCopy.enabled}
                </Text>
                <NativeToggle
                    disabled={busy}
                    label={automationCopy.enabled}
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
                        {automationCopy.needsTimezone}
                    </Text>
                )}
                {context.timezone && !context.hasLocation ? (
                    <Text className="text-muted-foreground text-sm">
                        {automationCopy.needsLocation}
                    </Text>
                ) : null}
            </View>

            <SheetSection
                description={automationCopy.triggers.description}
                title={automationCopy.triggers.title}
            >
                {triggers.map((trigger, index) => (
                    <TriggerCard
                        context={context}
                        disabled={busy}
                        key={trigger.id ?? `new-${index}`}
                        number={index + 1}
                        onChange={(next) =>
                            change({
                                triggers: replaceAt(triggers, index, next),
                            })
                        }
                        onRemove={
                            triggers.length > 1
                                ? () =>
                                      change({
                                          triggers: removeAt(triggers, index),
                                      })
                                : undefined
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

            <SheetSection
                description={automationCopy.conditions.description}
                title={automationCopy.conditions.title}
            >
                {conditions.length === 0 ? (
                    <Text className="text-muted-foreground text-sm">
                        {automationCopy.conditions.empty}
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

            <SheetSection
                description={automationCopy.actions.description}
                title={automationCopy.actions.title}
            >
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
                        onRemove={
                            actions.length > 1
                                ? () =>
                                      change({
                                          actions: removeAt(actions, index),
                                      })
                                : undefined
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
                {automationCopy.limits}
            </Text>

            {problems.length > 0 ? (
                <Notice title={automationCopy.problems}>
                    <View
                        accessibilityLabel={automationCopy.problems}
                        className="min-w-0 flex-1 gap-1"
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
                </Notice>
            ) : null}
            {conflict === 'deleted' ? (
                <Notice
                    description={automationCopy.conflict.deleted.description}
                    title={automationCopy.conflict.deleted.title}
                    tone="warning"
                />
            ) : conflict === 'changed' ? (
                <Notice
                    description={automationCopy.conflict.changed.description}
                    title={automationCopy.conflict.changed.title}
                    tone="warning"
                >
                    <Button
                        disabled={disabled}
                        onPress={() => void startFromTheirs()}
                        title={automationCopy.conflict.changed.action}
                        variant="outline"
                    />
                </Notice>
            ) : null}
            {error ? (
                <Notice
                    description={error}
                    title={
                        automation
                            ? failureTitle.saveAutomation
                            : failureTitle.createAutomation
                    }
                    tone="destructive"
                />
            ) : null}
            <View className="flex-row">
                <Button
                    busy={busy}
                    disabled={
                        disabled ||
                        problems.length > 0 ||
                        conflict === 'deleted'
                    }
                    onPress={() => void save()}
                    title={busy ? submit.busy : submit.action}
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
                    icon={Plus}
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
    onRemove?: () => void
    children: React.ReactNode
}) {
    return (
        <Card accessibilityLabel={label} className="gap-3">
            <View className="flex-row items-center justify-between">
                <Text className="font-medium text-base text-foreground">
                    {label}
                </Text>
                {onRemove ? (
                    <Button
                        accessibilityLabel={removeLabel}
                        disabled={disabled}
                        onPress={onRemove}
                        size="sm"
                        title="Remove"
                        variant="ghost"
                    />
                ) : null}
            </View>
            {children}
        </Card>
    )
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
    onRemove?: () => void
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
                label={FIELDS.type}
                onChange={(kind) =>
                    onChange(newTrigger(kind as TriggerInput['kind'], context))
                }
                options={kindOptions(
                    triggerKinds(context),
                    trigger.kind,
                    automationCopy.triggerKinds
                )}
                selected={trigger.kind}
            />
            {trigger.kind === 'time' ? (
                <>
                    <NativeTimeField
                        disabled={disabled}
                        label={FIELDS.time}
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
                <>
                    <NativeTimeField
                        disabled={disabled}
                        label={FIELDS.date}
                        mode="date"
                        onChange={(date) => onChange({ ...trigger, date })}
                        value={trigger.date}
                    />
                    <NativeTimeField
                        disabled={disabled}
                        label={FIELDS.time}
                        mode="time"
                        onChange={(time) => onChange({ ...trigger, time })}
                        value={trigger.time}
                    />
                </>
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
                        hint={FIELDS.holdHint}
                        label={FIELDS.hold}
                        onChange={(holdMinutes) =>
                            onChange({ ...trigger, holdMinutes })
                        }
                        optional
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
                label={FIELDS.type}
                onChange={(kind) =>
                    onChange(
                        newCondition(kind as ConditionInput['kind'], context)
                    )
                }
                options={kindOptions(
                    conditionKinds(context),
                    condition.kind,
                    automationCopy.conditionKinds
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
                        title={FIELDS.startsAt}
                    />
                    <TimePointFields
                        context={context}
                        disabled={disabled}
                        onChange={(end) => onChange({ ...condition, end })}
                        point={condition.end}
                        prefix="End"
                        title={FIELDS.endsAt}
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
    prefix: 'Start' | 'End'
    context: AutomationContext
    disabled: boolean
    onChange: (point: TimePoint) => void
}) {
    const selected = point.kind === 'time' ? 'time' : point.event
    const choices = [
        { value: 'time', label: TIME_POINTS.time },
        ...(context.hasLocation || point.kind === 'sun'
            ? [
                  { value: 'sunrise', label: TIME_POINTS.sunrise },
                  { value: 'sunset', label: TIME_POINTS.sunset },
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
                            ? {
                                  kind: 'time',
                                  time: windowTime(prefix === 'End'),
                              }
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
                label={FIELDS.event}
                onChange={(next) =>
                    onChange({ event: next as SunEvent, offsetMinutes })
                }
                options={[
                    { value: 'sunrise', label: TIME_POINTS.sunrise },
                    { value: 'sunset', label: TIME_POINTS.sunset },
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
    const { direction, minutes, changeDirection, changeMinutes } = useSunOffset(
        offsetMinutes,
        onChange
    )
    return (
        <>
            <NativePicker
                disabled={disabled}
                label={prefix ? `${prefix.trim()} offset` : FIELDS.offset}
                onChange={(next) => changeDirection(next as SunDirection)}
                options={[
                    { value: 'at', label: OFFSETS.at },
                    { value: 'before', label: OFFSETS.before },
                    { value: 'after', label: OFFSETS.after },
                ]}
                selected={direction}
            />
            {direction === 'at' ? null : (
                <NumberField
                    disabled={disabled}
                    label={prefix ? `${prefix.trim()} minutes` : FIELDS.minutes}
                    onChange={changeMinutes}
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
                            'h-12 justify-center rounded-sm border px-3',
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

function NumberField({
    label,
    value,
    optional,
    placeholder,
    hint,
    disabled,
    onChange,
}: {
    label: string
    hint?: string
    value: number | null
    optional?: boolean
    placeholder?: string
    disabled: boolean
    onChange: (value: number | null) => void
}) {
    const shown = value === null || Number.isNaN(value) ? '' : String(value)
    const [text, setText] = useState(shown)
    useEffect(() => {
        setText((was) =>
            Number(was) === value || (was === '' && shown === '') ? was : shown
        )
    }, [value, shown])
    return (
        <View className="gap-1">
            <Field
                accessibilityHint={hint}
                editable={!disabled}
                keyboardType="numbers-and-punctuation"
                label={label}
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
                value={text}
            />
            {hint ? (
                <Text className="text-muted-foreground text-xs">{hint}</Text>
            ) : null}
        </View>
    )
}

function devicePickerOptions(
    use: DeviceUse,
    selected: string,
    context: AutomationContext
) {
    const options = deviceOptions(use, selected, context)
    return selected
        ? options
        : [{ value: '', label: FIELDS.chooseDevice }, ...options]
}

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
                label={FIELDS.device}
                onChange={(deviceId) =>
                    onChange(newStatePart(context, deviceId))
                }
                options={devicePickerOptions('watch', part.deviceId, context)}
                selected={part.deviceId}
            />
            <NativePicker
                disabled={disabled}
                label={FIELDS.field}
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
                label={FIELDS.match}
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
                    label: automationCopy.matchKinds[kind],
                }))}
                selected={match.kind}
            />
            {field ? (
                match.kind === 'equals' ? (
                    <ValueField
                        disabled={disabled}
                        field={field}
                        label={FIELDS.value}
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
                        label={withUnit(FIELDS.value, field)}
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
                hint={range ? FIELDS.range(range) : undefined}
                label={withUnit(label, field)}
                onChange={(next) => onChange(next ?? Number.NaN)}
                value={typeof value === 'number' ? value : Number.NaN}
            />
        )
    }
    const values: (string | boolean)[] =
        kind.kind === 'boolean' ? [true, false] : kind.values
    const choices = values.map((v) => ({
        value: String(v),
        label: stateValueLabel(field.name, v),
    }))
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
    onRemove?: () => void
}) {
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
                label={FIELDS.device}
                onChange={(deviceId) => onChange(newAction(context, deviceId))}
                options={devicePickerOptions('set', action.deviceId, context)}
                selected={action.deviceId}
            />
            {settableFields(context, action.deviceId).map((field) => {
                const set = field.name in action.payload
                return (
                    <View className="gap-2" key={field.name}>
                        <View className="min-h-12 flex-row items-center justify-between gap-3">
                            <Text className="text-foreground text-sm">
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
