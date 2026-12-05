'use client'

import { useController, useDevices } from '@nemu/controller'
import {
    type AutomationContext,
    observableFields,
    refusalText,
    settableFields,
} from '@nemu/controller/automation-checks'
import { fieldLabel } from '@nemu/controller/automation-text'
import {
    AUTOMATION_LIMITS,
    type Automation,
    type DeviceStateFields,
    type StateField,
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
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
    type ActionDraft,
    type AutomationDraft,
    automationDraft,
    type ConditionDraft,
    checkDraft,
    emptyDraft,
    type MatchDraft,
    newAction,
    newCondition,
    newTrigger,
    type PointDraft,
    type TriggerDraft,
} from './automation-draft'
import {
    failureText,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'
import { PartFieldset, Select, TextInput, WeekdayPicker } from './form-controls'

/** Today's date in the Home timezone, `YYYY-MM-DD`. */
function homeToday(timezone: string | null): string {
    return new Intl.DateTimeFormat('en-CA', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date())
}

/** The value a field starts with when someone picks it. */
function startingValue(field: StateField | undefined): string {
    if (!field) return ''
    switch (field.value.kind) {
        case 'boolean':
            return 'true'
        case 'enum':
            return field.value.values[0] ?? ''
        case 'numeric':
            return ''
    }
}

type DeviceOption = { value: string; label: string }

/**
 * Creates an Automation, or edits `automation`. Offers only what the Home
 * can run: Devices and fields that report or accept state, their allowed
 * values, and sunrise and sunset once the Home location is set. Times are
 * wall-clock times in the Home timezone.
 */
export function AutomationEditor({ automation }: { automation?: Automation }) {
    const { listDeviceStateFields } = useController()
    const { devices } = useDevices()
    const [fields, setFields] = useState<DeviceStateFields[] | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let current = true
        listDeviceStateFields().then(
            (next) => {
                if (current) setFields(next)
            },
            (cause) => {
                if (current) setError(failureText(cause))
            }
        )
        return () => {
            current = false
        }
    }, [listDeviceStateFields])

    if (error) {
        return (
            <p className="text-destructive text-sm" role="alert">
                {error}
            </p>
        )
    }
    if (fields === null || devices === undefined) {
        return <Skeleton className="h-64 w-full" />
    }
    const names = new Map(devices.map((device) => [device.id, device.name]))
    return <EditorForm automation={automation} fields={fields} names={names} />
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

function EditorForm({
    automation,
    fields,
    names,
}: {
    automation?: Automation
    fields: DeviceStateFields[]
    names: Map<string, string>
}) {
    const { createAutomation, updateAutomation } = useController()
    const { timezone, location } = useHomeClock()
    const router = useRouter()
    const nameId = useId()
    const enabledId = useId()
    const today = homeToday(timezone.timezone)
    const [draft, setDraft] = useState<AutomationDraft>(() =>
        automation ? automationDraft(automation) : emptyDraft(today)
    )
    const [saving, setSaving] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const { conflict, ownSave } = useEditConflict(automation?.id)

    const context = useMemo<AutomationContext>(() => {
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
            fields: new Map(
                fields.map((device) => [device.deviceId, device.fields])
            ),
            deviceName: (deviceId) =>
                names.get(deviceId) ?? removed.get(deviceId) ?? 'A Device',
            timezone: timezone.timezone,
            hasLocation: location !== null,
        }
    }, [automation, fields, names, timezone.timezone, location])

    const deviceOptions = (pick: 'observable' | 'settable'): DeviceOption[] =>
        fields
            .filter((device) => device.fields.some((field) => field[pick]))
            .map((device) => ({
                value: device.deviceId,
                label: context.deviceName(device.deviceId),
            }))
            .sort((a, b) => a.label.localeCompare(b.label))

    const checked = checkDraft(draft, context)
    const update = (change: Partial<AutomationDraft>) => {
        setRefusal(null)
        setDraft((was) => ({ ...was, ...change }))
    }
    const replaceAt = <T,>(list: T[], index: number, item: T): T[] =>
        list.map((other, at) => (at === index ? item : other))

    const save = async () => {
        if (!checked.input || conflict === 'deleted') return
        setSaving(true)
        setRefusal(null)
        ownSave.current = true
        try {
            const saved = automation
                ? await updateAutomation(automation.id, checked.input)
                : await createAutomation(checked.input)
            router.push(`/automations/${saved.id}`)
        } catch (cause) {
            ownSave.current = false
            setRefusal(refusalText(cause, context))
            setSaving(false)
        }
    }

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
                        {timezone.timezone
                            ? `Times are in the Home timezone, ${timezone.timezone}.`
                            : "Times are in the Home timezone, which isn't set yet."}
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
                count={draft.triggers.length}
                description="Any one of these starts it."
                limit={AUTOMATION_LIMITS.triggers}
                limitText={`An Automation can have at most ${AUTOMATION_LIMITS.triggers} triggers.`}
                onAdd={() =>
                    update({
                        triggers: [
                            ...draft.triggers,
                            newTrigger('time', today),
                        ],
                    })
                }
                title="Triggers"
            >
                {draft.triggers.map((trigger, index) => (
                    <TriggerEditor
                        context={context}
                        deviceOptions={deviceOptions('observable')}
                        index={index}
                        key={trigger.key}
                        onChange={(next) =>
                            update({
                                triggers: replaceAt(
                                    draft.triggers,
                                    index,
                                    next
                                ),
                            })
                        }
                        onRemove={
                            draft.triggers.length > 1
                                ? () =>
                                      update({
                                          triggers: draft.triggers.filter(
                                              (_, at) => at !== index
                                          ),
                                      })
                                : undefined
                        }
                        today={today}
                        trigger={trigger}
                    />
                ))}
            </PartsCard>

            <PartsCard
                addLabel="Add condition"
                count={draft.conditions.length}
                description="Optional. Every one must hold when a trigger fires."
                limit={AUTOMATION_LIMITS.conditions}
                limitText={`An Automation can have at most ${AUTOMATION_LIMITS.conditions} conditions.`}
                onAdd={() =>
                    update({
                        conditions: [
                            ...draft.conditions,
                            newCondition('timeWindow'),
                        ],
                    })
                }
                title="Conditions"
            >
                {draft.conditions.map((condition, index) => (
                    <ConditionEditor
                        condition={condition}
                        context={context}
                        deviceOptions={deviceOptions('observable')}
                        index={index}
                        key={condition.key}
                        onChange={(next) =>
                            update({
                                conditions: replaceAt(
                                    draft.conditions,
                                    index,
                                    next
                                ),
                            })
                        }
                        onRemove={() =>
                            update({
                                conditions: draft.conditions.filter(
                                    (_, at) => at !== index
                                ),
                            })
                        }
                    />
                ))}
            </PartsCard>

            <PartsCard
                addLabel="Add action"
                count={draft.actions.length}
                description="Sent together when it runs. Each sets absolute values on one Device."
                limit={AUTOMATION_LIMITS.actions}
                limitText={`An Automation can have at most ${AUTOMATION_LIMITS.actions} actions.`}
                onAdd={() =>
                    update({ actions: [...draft.actions, newAction()] })
                }
                title="Actions"
            >
                {draft.actions.map((action, index) => (
                    <ActionEditor
                        action={action}
                        context={context}
                        deviceOptions={deviceOptions('settable')}
                        index={index}
                        key={action.key}
                        onChange={(next) =>
                            update({
                                actions: replaceAt(draft.actions, index, next),
                            })
                        }
                        onRemove={
                            draft.actions.length > 1
                                ? () =>
                                      update({
                                          actions: draft.actions.filter(
                                              (_, at) => at !== index
                                          ),
                                      })
                                : undefined
                        }
                    />
                ))}
            </PartsCard>

            {checked.problems.length > 0 ? (
                <div className="space-y-1.5 rounded-sm border border-dashed p-3">
                    <p className="font-medium text-sm">Before saving</p>
                    <ul className="list-disc space-y-1 pl-5 text-muted-foreground text-sm">
                        {checked.problems.map((problem) => (
                            <li key={problem}>
                                {problem}
                                {problem.startsWith('Set the Home timezone') ? (
                                    <>
                                        {' '}
                                        <Link
                                            className="text-primary underline-offset-4 hover:underline"
                                            href="/settings"
                                        >
                                            Home settings
                                        </Link>
                                    </>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                </div>
            ) : null}
            {conflict ? (
                <p className="text-sm text-warning" role="alert">
                    {conflict === 'deleted'
                        ? 'Someone deleted this Automation since you opened it, so it can’t be saved.'
                        : 'Someone changed this Automation since you opened it. Saving replaces their changes.'}
                </p>
            ) : null}
            {refusal ? (
                <p className="text-destructive text-sm" role="alert">
                    {refusal}
                </p>
            ) : null}
            <div className="flex gap-2">
                <Button
                    disabled={
                        saving ||
                        checked.problems.length > 0 ||
                        conflict === 'deleted'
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

/**
 * Whether the Automation being edited was changed or deleted by someone
 * else since the editor opened. Set `ownSave` before saving: pushes after
 * that are this editor's own.
 */
function useEditConflict(automationId: string | undefined) {
    const [conflict, setConflict] = useState<'changed' | 'deleted' | null>(null)
    const ownSave = useRef(false)
    useAutomationEvents((event) => {
        if (
            event.type !== 'automationChanged' ||
            event.automationId !== automationId ||
            ownSave.current
        ) {
            return
        }
        setConflict(event.change === 'deleted' ? 'deleted' : 'changed')
    })
    return { conflict, ownSave }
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

const TRIGGER_KINDS: { value: TriggerDraft['kind']; label: string }[] = [
    { value: 'time', label: 'Time of day' },
    { value: 'oneOff', label: 'One-off date and time' },
    { value: 'sun', label: 'Sunrise or sunset' },
    { value: 'state', label: 'Device state' },
]

const SUN_EVENTS = [
    { value: 'sunrise', label: 'Sunrise' },
    { value: 'sunset', label: 'Sunset' },
]

function TriggerEditor({
    trigger,
    index,
    context,
    deviceOptions,
    today,
    onChange,
    onRemove,
}: {
    trigger: TriggerDraft
    index: number
    context: AutomationContext
    deviceOptions: DeviceOption[]
    today: string
    onChange: (trigger: TriggerDraft) => void
    onRemove?: () => void
}) {
    const kinds = TRIGGER_KINDS.filter(
        ({ value }) =>
            value !== 'sun' || context.hasLocation || trigger.kind === 'sun'
    )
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
                        onChange({
                            ...newTrigger(kind as TriggerDraft['kind'], today),
                            key: trigger.key,
                        })
                    }}
                    options={kinds}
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
                        <TextInput
                            hint="Negative is before, from -180 to 180."
                            inputMode="numeric"
                            label="Offset (minutes)"
                            onChange={(offset) =>
                                onChange({ ...trigger, offset })
                            }
                            value={trigger.offset}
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
                        deviceId={trigger.deviceId}
                        deviceOptions={deviceOptions}
                        field={trigger.field}
                        match={trigger.match}
                        matchLabels={{
                            equals: 'is',
                            above: 'goes above',
                            below: 'goes below',
                        }}
                        onChange={(change) =>
                            onChange({ ...trigger, ...change })
                        }
                    />
                    <div className="grid gap-3 sm:grid-cols-2">
                        <TextInput
                            hint="Leave empty to run at once."
                            inputMode="numeric"
                            label="Only after it holds for (minutes)"
                            onChange={(hold) => onChange({ ...trigger, hold })}
                            value={trigger.hold}
                        />
                    </div>
                </>
            ) : null}
        </PartFieldset>
    )
}

function valueLabel(field: StateField | undefined): string {
    if (field?.value.kind === 'numeric' && field.value.unit) {
        return `Value (${field.value.unit})`
    }
    return 'Value'
}

/** Device, field, match and value for a State trigger or condition. */
function StateMatchFields({
    context,
    deviceOptions,
    deviceId,
    field,
    match,
    matchLabels,
    onChange,
}: {
    context: AutomationContext
    deviceOptions: DeviceOption[]
    deviceId: string
    field: string
    match: MatchDraft
    matchLabels: Record<MatchDraft['kind'], string>
    onChange: (change: {
        deviceId?: string
        field?: string
        match?: MatchDraft
    }) => void
}) {
    const fields = observableFields(context, deviceId)
    const chosen = fields.find((candidate) => candidate.name === field)
    const numeric = chosen?.value.kind === 'numeric'
    const pickField = (name: string, fromDevice: string) => {
        const next = observableFields(context, fromDevice).find(
            (candidate) => candidate.name === name
        )
        return {
            field: name,
            match: { kind: 'equals' as const, value: startingValue(next) },
        }
    }
    return (
        <div className="grid gap-3 sm:grid-cols-2">
            <Select
                label="Device"
                onChange={(next) => {
                    const first = observableFields(context, next)[0]
                    onChange({
                        deviceId: next,
                        ...pickField(first?.name ?? '', next),
                    })
                }}
                options={withMissing(deviceOptions, deviceId, context)}
                placeholder="Choose a Device"
                value={deviceId}
            />
            {deviceId ? (
                <Select
                    label="Field"
                    onChange={(next) => onChange(pickField(next, deviceId))}
                    options={fields.map((candidate) => ({
                        value: candidate.name,
                        label: fieldLabel(candidate.name),
                    }))}
                    value={field}
                />
            ) : null}
            {chosen ? (
                <>
                    <Select
                        label="Match"
                        onChange={(kind) =>
                            onChange({
                                match: {
                                    kind: kind as MatchDraft['kind'],
                                    value:
                                        kind === 'equals'
                                            ? startingValue(chosen)
                                            : '',
                                },
                            })
                        }
                        options={(numeric
                            ? (['equals', 'above', 'below'] as const)
                            : (['equals'] as const)
                        ).map((kind) => ({
                            value: kind,
                            label: matchLabels[kind],
                        }))}
                        value={match.kind}
                    />
                    <ValueControl
                        field={match.kind === 'equals' ? chosen : undefined}
                        label={valueLabel(chosen)}
                        onChange={(value) =>
                            onChange({ match: { ...match, value } })
                        }
                        value={match.value}
                    />
                </>
            ) : null}
        </div>
    )
}

/** Keeps a removed Device visible in a picker so the gap is clear. */
function withMissing(
    options: DeviceOption[],
    deviceId: string,
    context: AutomationContext
): { value: string; label: string; disabled?: boolean }[] {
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
 * A value for `field`: a choice for on/off, yes/no and enum fields, else a
 * number, within the field's range when it has one. Without a field, a plain
 * number (a threshold).
 */
function ValueControl({
    field,
    label,
    value,
    onChange,
}: {
    field: StateField | undefined
    label: string
    value: string
    onChange: (value: string) => void
}) {
    const kind = field?.value
    if (kind?.kind === 'boolean') {
        return (
            <Select
                label={label}
                onChange={onChange}
                options={[
                    { value: 'true', label: 'true' },
                    { value: 'false', label: 'false' },
                ]}
                value={value}
            />
        )
    }
    if (kind?.kind === 'enum') {
        return (
            <Select
                label={label}
                onChange={onChange}
                options={kind.values.map((option) => ({
                    value: option,
                    label: option,
                }))}
                value={value}
            />
        )
    }
    const range = kind?.kind === 'numeric' ? kind.range : undefined
    return (
        <TextInput
            hint={range ? `From ${range.min} to ${range.max}.` : undefined}
            inputMode="decimal"
            label={label}
            onChange={onChange}
            value={value}
        />
    )
}

const CONDITION_KINDS: { value: ConditionDraft['kind']; label: string }[] = [
    { value: 'timeWindow', label: 'Time window' },
    { value: 'weekdays', label: 'Weekdays' },
    { value: 'state', label: 'Device state' },
]

function ConditionEditor({
    condition,
    index,
    context,
    deviceOptions,
    onChange,
    onRemove,
}: {
    condition: ConditionDraft
    index: number
    context: AutomationContext
    deviceOptions: DeviceOption[]
    onChange: (condition: ConditionDraft) => void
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
                        onChange({
                            ...newCondition(kind as ConditionDraft['kind']),
                            key: condition.key,
                        })
                    }}
                    options={CONDITION_KINDS}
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
                    deviceId={condition.deviceId}
                    deviceOptions={deviceOptions}
                    field={condition.field}
                    match={condition.match}
                    matchLabels={{
                        equals: 'is',
                        above: 'is above',
                        below: 'is below',
                    }}
                    onChange={(change) => onChange({ ...condition, ...change })}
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
    point: PointDraft
    end: boolean
    context: AutomationContext
    onChange: (point: PointDraft) => void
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
                                  offset:
                                      point.kind === 'sun' ? point.offset : '0',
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
                <TextInput
                    hint="Negative is before."
                    inputMode="numeric"
                    label={`${which} offset (minutes)`}
                    onChange={(offset) => onChange({ ...point, offset })}
                    value={point.offset}
                />
            )}
        </div>
    )
}

function ActionEditor({
    action,
    index,
    context,
    deviceOptions,
    onChange,
    onRemove,
}: {
    action: ActionDraft
    index: number
    context: AutomationContext
    deviceOptions: DeviceOption[]
    onChange: (action: ActionDraft) => void
    onRemove?: () => void
}) {
    const fields = settableFields(context, action.deviceId)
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
                        onChange({ ...action, deviceId, values: {} })
                    }
                    options={withMissing(
                        deviceOptions,
                        action.deviceId,
                        context
                    )}
                    placeholder="Choose a Device"
                    value={action.deviceId}
                />
            </div>
            {fields.length > 0 ? (
                <div className="space-y-2">
                    {fields.map((field) => (
                        <SettableField
                            field={field}
                            key={field.name}
                            onChange={(value) => {
                                const values = { ...action.values }
                                if (value === undefined)
                                    delete values[field.name]
                                else values[field.name] = value
                                onChange({ ...action, values })
                            }}
                            value={action.values[field.name]}
                        />
                    ))}
                </div>
            ) : null}
        </PartFieldset>
    )
}

function SettableField({
    field,
    value,
    onChange,
}: {
    field: StateField
    value: string | undefined
    onChange: (value: string | undefined) => void
}) {
    const id = useId()
    return (
        <div className="grid items-end gap-3 sm:grid-cols-2">
            <label className="flex h-9 items-center gap-2 text-sm" htmlFor={id}>
                <input
                    checked={value !== undefined}
                    className="accent-primary"
                    id={id}
                    onChange={(event) =>
                        onChange(
                            event.target.checked
                                ? startingValue(field)
                                : undefined
                        )
                    }
                    type="checkbox"
                />
                Set {fieldLabel(field.name)}
            </label>
            {value !== undefined ? (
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
