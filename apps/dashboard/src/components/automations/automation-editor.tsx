'use client'

import { useController, useDevices } from '@nemu/controller'
import {
    type AutomationContext,
    observableFields,
    settableFields,
} from '@nemu/controller/automation-checks'
import {
    conditionKinds,
    firstValue,
    kindOptions,
    newAction,
    newCondition,
    newStatePart,
    newTrigger,
    removeAt,
    replaceAt,
    triggerKinds,
    withActionField,
} from '@nemu/controller/automation-draft'
import {
    useAutomationDraft,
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
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import { LoaderCircleIcon, PlusIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useId, useMemo, useState } from 'react'
import { failureText, LoadFailed, useHomeClock } from './automations-gate'
import {
    PartFieldset,
    SelectField,
    TextInput,
    WeekdayPicker,
} from './form-controls'

type Option = { value: string; label: string; disabled?: boolean }

export function AutomationEditor({ automation }: { automation?: Automation }) {
    const [attempt, setAttempt] = useState(0)
    return (
        <EditorLoader
            automation={automation}
            key={attempt}
            onRetry={() => setAttempt((was) => was + 1)}
        />
    )
}

function EditorLoader({
    automation,
    onRetry,
}: {
    automation?: Automation
    onRetry: () => void
}) {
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
            <LoadFailed
                error={failureText(read.error)}
                onRetry={onRetry}
                title="Couldn’t load what your Devices can do"
            />
        )
    }
    if (context === null) return <Skeleton className="h-64 w-full" />
    return <EditorForm automation={automation} context={context} />
}

export function EditAutomation({ automationId }: { automationId: string }) {
    const { getAutomation } = useController()
    const [automation, setAutomation] = useState<Automation | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [attempt, setAttempt] = useState(0)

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
    }, [automationId, getAutomation, attempt])

    if (error) {
        return (
            <LoadFailed
                error={error}
                onRetry={() => {
                    setError(null)
                    setAttempt((was) => was + 1)
                }}
                title="Couldn’t load this Automation"
            />
        )
    }
    if (automation === null) return <Skeleton className="h-64 w-full" />
    return <AutomationEditor automation={automation} />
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
    const router = useRouter()
    const nameId = useId()
    const enabledId = useId()
    const {
        draft,
        change: update,
        problems,
        conflict,
        saving,
        refusal,
        save,
        startFromTheirs,
    } = useAutomationDraft(automation, context, (saved) =>
        router.push(`/automations/${saved.id}`)
    )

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
                    <label
                        className="block font-medium text-sm"
                        htmlFor={nameId}
                    >
                        Name
                    </label>
                    <Input
                        className="max-w-md"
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
                <Notice title="Before saving">
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground text-sm">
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
                </Notice>
            ) : null}
            {conflict === 'deleted' ? (
                <Notice
                    description="Someone deleted this Automation since you opened it, so it can’t be saved."
                    role="alert"
                    tone="warning"
                />
            ) : conflict === 'changed' ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void startFromTheirs()}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            Load their version
                        </Button>
                    }
                    description="Someone changed this Automation since you opened it. Saving replaces their changes."
                    role="alert"
                    tone="warning"
                />
            ) : null}
            {refusal ? (
                <Notice
                    description={refusal}
                    title="Couldn’t save the Automation"
                    tone="destructive"
                />
            ) : null}
            <div className="flex gap-2">
                <Button
                    disabled={
                        saving || problems.length > 0 || conflict === 'deleted'
                    }
                    type="submit"
                >
                    {saving ? (
                        <>
                            <LoaderCircleIcon
                                className="animate-spin"
                                data-icon="inline-start"
                            />
                            Saving…
                        </>
                    ) : (
                        'Save Automation'
                    )}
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
                <SelectField
                    label="Kind"
                    onChange={(kind) => {
                        if (kind === trigger.kind) return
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
                        <SelectField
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
            <SelectField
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
                <SelectField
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
                    <SelectField
                        label="Match"
                        onChange={(kind) => {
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
        kind.kind === 'boolean'
            ? [true, false]
            : kind.values.filter((option) => option !== '')
    return (
        <SelectField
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
                <SelectField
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
            <SelectField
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
                <SelectField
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
