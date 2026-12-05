'use client'

import { useController, useDevices } from '@nemu/controller'
import {
    type AutomationContext,
    automationProblems,
    observableFields,
    refusalText,
    settableFields,
} from '@nemu/controller/automation-checks'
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
} from '@nemu/controller/automation-draft'
import {
    useEditConflict,
    useStateFields,
} from '@nemu/controller/automation-hooks'
import {
    fieldLabel,
    stateValueLabel,
    withUnit,
} from '@nemu/controller/automation-text'
import {
    type ActionInput,
    AUTOMATION_LIMITS,
    type Automation,
    type AutomationInput,
    type ConditionInput,
    type StateField,
    type StateMatch,
    type StateValue,
    type TimePoint,
    type TriggerInput,
} from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import { LoaderCircleIcon, PlusIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useId, useMemo, useState } from 'react'
import { failureText, useHomeClock } from './automations-gate'
import { PartFieldset, Select, TextInput, WeekdayPicker } from './form-controls'

type Option = { value: string; label: string; disabled?: boolean }

/**
 * Creates an Automation, or edits `automation`. Offers only what the Home
 * can run: Devices and fields that report or accept state, their allowed
 * values, times once the Home timezone is set, and sunrise and sunset once
 * the Home location is. Times are wall-clock times in the Home timezone.
 */
export function AutomationEditor({ automation }: { automation?: Automation }) {
    const read = useStateFields()
    const { devices } = useDevices()
    const { timezone, location } = useHomeClock()

    const context = useMemo<AutomationContext | null>(() => {
        if (read.state !== 'loaded' || devices === undefined) return null
        const names = new Map(devices.map((device) => [device.id, device.name]))
        const removed = new Map<string, string>()
        for (const part of [
            ...(automation?.triggers ?? []),
            ...(automation?.conditions ?? []),
            ...(automation?.actions ?? []),
        ]) {
            if ('deviceId' in part && 'deviceName' in part) {
                removed.set(part.deviceId, part.deviceName)
            }
        }
        return {
            fields: read.fields,
            deviceName: (deviceId) =>
                names.get(deviceId) ?? removed.get(deviceId) ?? 'A Device',
            timezone: timezone.timezone,
            hasLocation: location !== null,
        }
    }, [automation, read, devices, timezone.timezone, location])

    if (read.state === 'failed') {
        return (
            <p className="text-destructive text-sm" role="alert">
                {failureText(read.error)}
            </p>
        )
    }
    if (context === null) return <Skeleton className="h-64 w-full" />
    return <EditorForm automation={automation} context={context} />
}

/** Loads an Automation, then edits it. */
export function EditAutomation({ automationId }: { automationId: string }) {
    const { getAutomation } = useController()
    const [automation, setAutomation] = useState<Automation | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let current = true
        getAutomation(automationId).then(
            (loaded) => {
                if (current) setAutomation(loaded)
            },
            (cause) => {
                if (current) setError(failureText(cause))
            }
        )
        return () => {
            current = false
        }
    }, [automationId, getAutomation])

    if (error) {
        return (
            <p className="text-destructive text-sm" role="alert">
                {error}
            </p>
        )
    }
    if (automation === null) return <Skeleton className="h-64 w-full" />
    return <AutomationEditor automation={automation} />
}

function replaceAt<T>(list: readonly T[], index: number, item: T): T[] {
    return list.map((other, at) => (at === index ? item : other))
}

function removeAt<T>(list: readonly T[], index: number): T[] {
    return list.filter((_, at) => at !== index)
}

function HomeSettingsLink() {
    return (
        <Link
            className="text-primary underline-offset-4 hover:underline"
            href="/settings"
        >
            Home settings
        </Link>
    )
}

function EditorForm({
    automation,
    context,
}: {
    automation?: Automation
    context: AutomationContext
}) {
    const { createAutomation, updateAutomation } = useController()
    const router = useRouter()
    const nameId = useId()
    const enabledId = useId()
    const [draft, setDraft] = useState<AutomationInput>(() =>
        draftFrom(automation, context)
    )
    const [saving, setSaving] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const { conflict, ownSave, loadTheirs } = useEditConflict(automation?.id)
    const problems = useMemo(
        () => automationProblems(draft, context),
        [draft, context]
    )

    const update = (change: Partial<AutomationInput>) => {
        setRefusal(null)
        setDraft((was) => ({ ...was, ...change }))
    }

    const save = async () => {
        if (problems.length > 0 || conflict === 'deleted') return
        setSaving(true)
        setRefusal(null)
        ownSave.current = true
        try {
            const input = { ...draft, name: draft.name.trim() }
            const saved = automation
                ? await updateAutomation(automation.id, input)
                : await createAutomation(input)
            router.push(`/automations/${saved.id}`)
        } catch (cause) {
            ownSave.current = false
            setRefusal(refusalText(cause, context))
            setSaving(false)
        }
    }

    const startFromTheirs = async () => {
        setRefusal(null)
        try {
            setDraft(draftFrom(await loadTheirs(), context))
        } catch (cause) {
            setRefusal(failureText(cause))
        }
    }

    const { triggers, conditions, actions } = draft

    return (
        <form
            className="space-y-6"
            onSubmit={(event) => {
                event.preventDefault()
                void save()
            }}
        >
            <Card>
                <CardContent className="space-y-2">
                    <label className="font-medium text-sm" htmlFor={nameId}>
                        Name
                    </label>
                    <Input
                        id={nameId}
                        maxLength={100}
                        onChange={(event) =>
                            update({ name: event.target.value })
                        }
                        placeholder="Porch light at sunset"
                        value={draft.name}
                    />
                    <p className="text-muted-foreground text-xs">
                        {context.timezone ? (
                            `Times are in the Home timezone, ${context.timezone}.`
                        ) : (
                            <>
                                Set the Home timezone in <HomeSettingsLink /> to
                                use times and days.
                            </>
                        )}
                    </p>
                    <div className="flex items-center gap-2 pt-2">
                        <Switch
                            checked={draft.enabled}
                            id={enabledId}
                            onCheckedChange={(enabled) => update({ enabled })}
                        />
                        <label className="text-sm" htmlFor={enabledId}>
                            Enabled
                        </label>
                    </div>
                </CardContent>
            </Card>

            <PartsCard
                addLabel="Add trigger"
                count={triggers.length}
                description="Any one of these starts it."
                limit={AUTOMATION_LIMITS.triggers}
                limitText={`An Automation can have at most ${AUTOMATION_LIMITS.triggers} triggers.`}
                onAdd={() =>
                    update({
                        triggers: [
                            ...triggers,
                            newTrigger(
                                triggerKinds(context)[0] ?? 'state',
                                context
                            ),
                        ],
                    })
                }
                title="Triggers"
            >
                {triggers.map((trigger, index) => (
                    <TriggerEditor
                        context={context}
                        index={index}
                        // Triggers keep their ids; new ones go by position.
                        key={trigger.id ?? `new-${index}`}
                        onChange={(next) =>
                            update({
                                triggers: replaceAt(triggers, index, next),
                            })
                        }
                        onRemove={
                            triggers.length > 1
                                ? () =>
                                      update({
                                          triggers: removeAt(triggers, index),
                                      })
                                : undefined
                        }
                        trigger={trigger}
                    />
                ))}
            </PartsCard>

            <PartsCard
                addLabel="Add condition"
                count={conditions.length}
                description="Optional. Every one must hold when a trigger fires."
                limit={AUTOMATION_LIMITS.conditions}
                limitText={`An Automation can have at most ${AUTOMATION_LIMITS.conditions} conditions.`}
                onAdd={() =>
                    update({
                        conditions: [
                            ...conditions,
                            newCondition(
                                conditionKinds(context)[0] ?? 'state',
                                context
                            ),
                        ],
                    })
                }
                title="Conditions"
            >
                {conditions.map((condition, index) => (
                    <ConditionEditor
                        condition={condition}
                        context={context}
                        index={index}
                        // Conditions have no ids; their order is fixed.
                        key={index}
                        onChange={(next) =>
                            update({
                                conditions: replaceAt(conditions, index, next),
                            })
                        }
                        onRemove={() =>
                            update({ conditions: removeAt(conditions, index) })
                        }
                    />
                ))}
            </PartsCard>

            <PartsCard
                addLabel="Add action"
                count={actions.length}
                description="Sent together when it runs. Each sets absolute values on one Device."
                limit={AUTOMATION_LIMITS.actions}
                limitText={`An Automation can have at most ${AUTOMATION_LIMITS.actions} actions.`}
                onAdd={() =>
                    update({ actions: [...actions, newAction(context)] })
                }
                title="Actions"
            >
                {actions.map((action, index) => (
                    <ActionEditor
                        action={action}
                        context={context}
                        index={index}
                        key={index}
                        onChange={(next) =>
                            update({ actions: replaceAt(actions, index, next) })
                        }
                        onRemove={
                            actions.length > 1
                                ? () =>
                                      update({
                                          actions: removeAt(actions, index),
                                      })
                                : undefined
                        }
                    />
                ))}
            </PartsCard>

            {problems.length > 0 ? (
                <div className="space-y-1.5 rounded-sm border border-dashed p-3">
                    <p className="font-medium text-sm">Before saving</p>
                    <ul className="list-disc space-y-1 pl-5 text-muted-foreground text-sm">
                        {problems.map((problem) => (
                            <li key={problem}>
                                {problem}
                                {problem.startsWith('Set the Home timezone') ? (
                                    <>
                                        {' '}
                                        <HomeSettingsLink />
                                    </>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}
            {conflict === 'deleted' ? (
                <p className="text-sm text-warning" role="alert">
                    Someone deleted this Automation since you opened it, so it
                    can’t be saved.
                </p>
            ) : conflict === 'changed' ? (
                <div className="flex flex-wrap items-center gap-3">
                    <p className="text-sm text-warning" role="alert">
                        Someone changed this Automation since you opened it.
                        Saving replaces their changes.
                    </p>
                    <Button
                        onClick={() => void startFromTheirs()}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        Load their version
                    </Button>
                </div>
            ) : null}
            {refusal ? (
                <p className="text-destructive text-sm" role="alert">
                    {refusal}
                </p>
            ) : null}
            <div className="flex gap-2">
                <Button
                    disabled={
                        saving || problems.length > 0 || conflict === 'deleted'
                    }
                    type="submit"
                >
                    {saving ? (
                        <LoaderCircleIcon
                            className="animate-spin"
                            data-icon="inline-start"
                        />
                    ) : null}
                    Save Automation
                </Button>
                <Button asChild variant="ghost">
                    <Link
                        href={
                            automation
                                ? `/automations/${automation.id}`
                                : '/automations'
                        }
                    >
                        Cancel
                    </Link>
                </Button>
            </div>
        </form>
    )
}

function PartsCard({
    title,
    description,
    count,
    limit,
    limitText,
    addLabel,
    onAdd,
    children,
}: {
    title: string
    description: string
    count: number
    limit: number
    limitText: string
    addLabel: string
    onAdd: () => void
    children: React.ReactNode
}) {
    const full = count >= limit
    return (
        <Card>
            <CardHeader>
                <CardTitle>{title}</CardTitle>
                <CardDescription>{description}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                {children}
                <div className="flex flex-wrap items-center gap-3">
                    <Button
                        disabled={full}
                        onClick={onAdd}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        <PlusIcon data-icon="inline-start" />
                        {addLabel}
                    </Button>
                    {full ? (
                        <p className="text-muted-foreground text-xs">
                            {limitText}
                        </p>
                    ) : null}
                </div>
            </CardContent>
        </Card>
    )
}

/** With the current kind kept on offer, so an old one still shows. */
function kindOptions<K extends string>(
    allowed: readonly K[],
    current: K,
    labels: Record<K, string>
): Option[] {
    const kinds = allowed.includes(current) ? allowed : [...allowed, current]
    return kinds.map((kind) => ({ value: kind, label: labels[kind] }))
}

const TRIGGER_KINDS: Record<TriggerInput['kind'], string> = {
    time: 'Time of day',
    oneOff: 'One-off date and time',
    sun: 'Sunrise or sunset',
    state: 'Device state',
}

const SUN_EVENTS = [
    { value: 'sunrise', label: 'Sunrise' },
    { value: 'sunset', label: 'Sunset' },
]

/**
 * A number typed as text. What isn't a number yet is passed on as `NaN`
 * (or `null` when `optional` and empty) for the checks to point out.
 */
function NumberInput({
    label,
    hint,
    value,
    optional,
    onChange,
}: {
    label: string
    hint?: string
    value: number | null
    optional?: boolean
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
        <TextInput
            hint={hint}
            inputMode="decimal"
            label={label}
            onChange={(next) => {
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
            value={text}
        />
    )
}

function TriggerEditor({
    trigger,
    index,
    context,
    onChange,
    onRemove,
}: {
    trigger: TriggerInput
    index: number
    context: AutomationContext
    onChange: (trigger: TriggerInput) => void
    onRemove?: () => void
}) {
    return (
        <PartFieldset
            legend={`Trigger ${index + 1}`}
            onRemove={onRemove}
            removeLabel="Remove"
        >
            <div className="grid gap-3 sm:grid-cols-2">
                <Select
                    label="Kind"
                    onChange={(kind) => {
                        if (kind === trigger.kind) return
                        // A trigger of another kind is a new trigger, with its
                        // own run history.
                        onChange(
                            newTrigger(kind as TriggerInput['kind'], context)
                        )
                    }}
                    options={kindOptions(
                        triggerKinds(context),
                        trigger.kind,
                        TRIGGER_KINDS
                    )}
                    value={trigger.kind}
                />
                {trigger.kind === 'time' || trigger.kind === 'oneOff' ? (
                    <>
                        {trigger.kind === 'oneOff' ? (
                            <TextInput
                                label="Date"
                                onChange={(date) =>
                                    onChange({ ...trigger, date })
                                }
                                type="date"
                                value={trigger.date}
                            />
                        ) : null}
                        <TextInput
                            label="Time"
                            onChange={(time) => onChange({ ...trigger, time })}
                            type="time"
                            value={trigger.time}
                        />
                    </>
                ) : null}
                {trigger.kind === 'sun' ? (
                    <>
                        <Select
                            label="Event"
                            onChange={(event) =>
                                onChange({
                                    ...trigger,
                                    event: event as 'sunrise' | 'sunset',
                                })
                            }
                            options={SUN_EVENTS}
                            value={trigger.event}
                        />
                        <NumberInput
                            hint="Negative is before, from -180 to 180."
                            label="Offset (minutes)"
                            onChange={(offset) =>
                                onChange({
                                    ...trigger,
                                    offsetMinutes: offset ?? Number.NaN,
                                })
                            }
                            value={trigger.offsetMinutes}
                        />
                    </>
                ) : null}
            </div>
            {trigger.kind === 'time' ? (
                <WeekdayPicker
                    onChange={(weekdays) => onChange({ ...trigger, weekdays })}
                    value={trigger.weekdays}
                />
            ) : null}
            {trigger.kind === 'state' ? (
                <>
                    <StateMatchFields
                        context={context}
                        matchLabels={{
                            equals: 'is',
                            above: 'goes above',
                            below: 'goes below',
                        }}
                        onChange={(part) => onChange({ ...trigger, ...part })}
                        part={trigger}
                    />
                    <div className="grid gap-3 sm:grid-cols-2">
                        <NumberInput
                            hint="Leave empty to run at once."
                            label="Only after it holds for (minutes)"
                            onChange={(holdMinutes) =>
                                onChange({ ...trigger, holdMinutes })
                            }
                            optional
                            value={trigger.holdMinutes ?? null}
                        />
                    </div>
                </>
            ) : null}
        </PartFieldset>
    )
}

type Watched = { deviceId: string; field: string; match: StateMatch }

/** Device, field, match and value for a State trigger or condition. */
function StateMatchFields({
    context,
    part,
    matchLabels,
    onChange,
}: {
    context: AutomationContext
    part: Watched
    matchLabels: Record<StateMatch['kind'], string>
    onChange: (part: Watched) => void
}) {
    const devices = [...context.fields.keys()].filter(
        (id) => observableFields(context, id).length > 0
    )
    const fields = observableFields(context, part.deviceId)
    const chosen = fields.find((candidate) => candidate.name === part.field)
    const numeric = chosen?.value.kind === 'numeric'
    const { match } = part
    return (
        <div className="grid gap-3 sm:grid-cols-2">
            <Select
                label="Device"
                onChange={(deviceId) =>
                    onChange(newStatePart(context, deviceId))
                }
                options={withMissing(
                    deviceOptions(devices, context),
                    part.deviceId,
                    context
                )}
                placeholder="Choose a Device"
                value={part.deviceId}
            />
            {part.deviceId ? (
                <Select
                    label="Field"
                    onChange={(name) => {
                        const next = fields.find((f) => f.name === name)
                        onChange({
                            ...part,
                            field: name,
                            match: {
                                kind: 'equals',
                                value: next ? firstValue(next) : '',
                            },
                        })
                    }}
                    options={fields.map((candidate) => ({
                        value: candidate.name,
                        label: fieldLabel(candidate.name),
                    }))}
                    value={part.field}
                />
            ) : null}
            {chosen ? (
                <>
                    <Select
                        label="Match"
                        onChange={(kind) => {
                            // A number carries over; anything else starts afresh.
                            const number =
                                match.kind === 'equals'
                                    ? typeof match.value === 'number'
                                        ? match.value
                                        : firstValue(chosen)
                                    : match.threshold
                            onChange({
                                ...part,
                                match:
                                    kind === 'equals'
                                        ? { kind: 'equals', value: number }
                                        : {
                                              kind: kind as 'above' | 'below',
                                              threshold: Number(number),
                                          },
                            })
                        }}
                        options={(numeric
                            ? (['equals', 'above', 'below'] as const)
                            : (['equals'] as const)
                        ).map((kind) => ({
                            value: kind,
                            label: matchLabels[kind],
                        }))}
                        value={match.kind}
                    />
                    {match.kind === 'equals' ? (
                        <ValueControl
                            field={chosen}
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
                        <NumberInput
                            label={withUnit('Value', chosen)}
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
                    )}
                </>
            ) : null}
        </div>
    )
}

function deviceOptions(
    deviceIds: readonly string[],
    context: AutomationContext
): Option[] {
    return deviceIds
        .map((id) => ({ value: id, label: context.deviceName(id) }))
        .sort((a, b) => a.label.localeCompare(b.label))
}

/** Keeps a removed Device visible in a picker so the gap is clear. */
function withMissing(
    options: Option[],
    deviceId: string,
    context: AutomationContext
): Option[] {
    if (!deviceId || options.some((option) => option.value === deviceId)) {
        return options
    }
    return [
        ...options,
        {
            value: deviceId,
            label: `${context.deviceName(deviceId)} (removed)`,
            disabled: true,
        },
    ]
}

/**
 * A value for `field`: a choice for on/off, yes/no and listed values, in
 * words, else a number, with its unit and within its range when it has one.
 */
function ValueControl({
    field,
    label,
    value,
    onChange,
}: {
    field: StateField
    label: string
    value: unknown
    onChange: (value: StateValue) => void
}) {
    const kind = field.value
    if (kind.kind === 'numeric') {
        const range = kind.range
        return (
            <NumberInput
                hint={range ? `From ${range.min} to ${range.max}.` : undefined}
                label={withUnit(label, field)}
                onChange={(next) => onChange(next ?? Number.NaN)}
                value={typeof value === 'number' ? value : Number.NaN}
            />
        )
    }
    const values: (string | boolean)[] =
        kind.kind === 'boolean' ? [true, false] : kind.values
    return (
        <Select
            label={label}
            onChange={(next) =>
                onChange(kind.kind === 'boolean' ? next === 'true' : next)
            }
            options={values.map((option) => ({
                value: String(option),
                label: stateValueLabel(field.name, option),
            }))}
            value={String(value)}
        />
    )
}

const CONDITION_KINDS: Record<ConditionInput['kind'], string> = {
    timeWindow: 'Time window',
    weekdays: 'Weekdays',
    state: 'Device state',
}

function ConditionEditor({
    condition,
    index,
    context,
    onChange,
    onRemove,
}: {
    condition: ConditionInput
    index: number
    context: AutomationContext
    onChange: (condition: ConditionInput) => void
    onRemove: () => void
}) {
    return (
        <PartFieldset
            legend={`Condition ${index + 1}`}
            onRemove={onRemove}
            removeLabel="Remove"
        >
            <div className="grid gap-3 sm:grid-cols-2">
                <Select
                    label="Kind"
                    onChange={(kind) => {
                        if (kind === condition.kind) return
                        onChange(
                            newCondition(
                                kind as ConditionInput['kind'],
                                context
                            )
                        )
                    }}
                    options={kindOptions(
                        conditionKinds(context),
                        condition.kind,
                        CONDITION_KINDS
                    )}
                    value={condition.kind}
                />
            </div>
            {condition.kind === 'timeWindow' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                    <PointEditor
                        context={context}
                        end={false}
                        onChange={(start) => onChange({ ...condition, start })}
                        point={condition.start}
                    />
                    <PointEditor
                        context={context}
                        end
                        onChange={(end) => onChange({ ...condition, end })}
                        point={condition.end}
                    />
                </div>
            ) : null}
            {condition.kind === 'weekdays' ? (
                <WeekdayPicker
                    onChange={(weekdays) =>
                        onChange({ ...condition, weekdays })
                    }
                    value={condition.weekdays}
                />
            ) : null}
            {condition.kind === 'state' ? (
                <StateMatchFields
                    context={context}
                    matchLabels={{
                        equals: 'is',
                        above: 'is above',
                        below: 'is below',
                    }}
                    onChange={(part) => onChange({ ...condition, ...part })}
                    part={condition}
                />
            ) : null}
        </PartFieldset>
    )
}

/** One end of a time window: a time of day, or sunrise or sunset with an offset. */
function PointEditor({
    point,
    end,
    context,
    onChange,
}: {
    point: TimePoint
    end: boolean
    context: AutomationContext
    onChange: (point: TimePoint) => void
}) {
    const which = end ? 'End' : 'Start'
    const sunAllowed = context.hasLocation || point.kind === 'sun'
    const choice = point.kind === 'time' ? 'time' : point.event
    return (
        <div className="space-y-3">
            <Select
                label={end ? 'Ends at' : 'Starts at'}
                onChange={(next) =>
                    onChange(
                        next === 'time'
                            ? { kind: 'time', time: end ? '06:00' : '22:00' }
                            : {
                                  kind: 'sun',
                                  event: next as 'sunrise' | 'sunset',
                                  offsetMinutes:
                                      point.kind === 'sun'
                                          ? point.offsetMinutes
                                          : 0,
                              }
                    )
                }
                options={[
                    { value: 'time', label: 'A time' },
                    ...(sunAllowed ? SUN_EVENTS : []),
                ]}
                value={choice}
            />
            {point.kind === 'time' ? (
                <TextInput
                    label={`${which} time`}
                    onChange={(time) => onChange({ kind: 'time', time })}
                    type="time"
                    value={point.time}
                />
            ) : (
                <NumberInput
                    hint="Negative is before."
                    label={`${which} offset (minutes)`}
                    onChange={(offset) =>
                        onChange({
                            ...point,
                            offsetMinutes: offset ?? Number.NaN,
                        })
                    }
                    value={point.offsetMinutes}
                />
            )}
        </div>
    )
}

function ActionEditor({
    action,
    index,
    context,
    onChange,
    onRemove,
}: {
    action: ActionInput
    index: number
    context: AutomationContext
    onChange: (action: ActionInput) => void
    onRemove?: () => void
}) {
    const devices = [...context.fields.keys()].filter(
        (id) => settableFields(context, id).length > 0
    )
    const setField = (field: string, value: unknown) =>
        onChange({
            ...action,
            payload: withActionField(action.payload, field, value),
        })
    return (
        <PartFieldset
            legend={`Action ${index + 1}`}
            onRemove={onRemove}
            removeLabel="Remove"
        >
            <div className="grid gap-3 sm:grid-cols-2">
                <Select
                    label="Device"
                    onChange={(deviceId) =>
                        onChange(newAction(context, deviceId))
                    }
                    options={withMissing(
                        deviceOptions(devices, context),
                        action.deviceId,
                        context
                    )}
                    placeholder="Choose a Device"
                    value={action.deviceId}
                />
            </div>
            {settableFields(context, action.deviceId).map((field) => (
                <SettableField
                    field={field}
                    key={field.name}
                    onChange={(value) => setField(field.name, value)}
                    value={action.payload[field.name]}
                />
            ))}
        </PartFieldset>
    )
}

function SettableField({
    field,
    value,
    onChange,
}: {
    field: StateField
    value: unknown
    onChange: (value: StateValue | undefined) => void
}) {
    const id = useId()
    const set = value !== undefined
    return (
        <div className="grid items-end gap-3 sm:grid-cols-2">
            <label className="flex h-9 items-center gap-2 text-sm" htmlFor={id}>
                <input
                    checked={set}
                    className="accent-primary"
                    id={id}
                    onChange={(event) =>
                        onChange(
                            event.target.checked ? firstValue(field) : undefined
                        )
                    }
                    type="checkbox"
                />
                Set {fieldLabel(field.name)}
            </label>
            {set ? (
                <ValueControl
                    field={field}
                    label={`${fieldLabel(field.name)} value`}
                    onChange={onChange}
                    value={value}
                />
            ) : null}
        </div>
    )
}
