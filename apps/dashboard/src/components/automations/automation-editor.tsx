'use client'

import { failureTitle, useController, useDevices } from '@nemu/controller'
import {
    type AutomationContext,
    observableFields,
    settableFields,
} from '@nemu/controller/automation-checks'
import {
    conditionKinds,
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
    withUnit,
} from '@nemu/controller/automation-text'
import {
    type ActionInput,
    ApiError,
    AUTOMATION_ERROR_CODES,
    AUTOMATION_LIMITS,
    type Automation,
    type ConditionInput,
    type StateField,
    type StateMatch,
    type StateValue,
    type SunEvent,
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
import { DialogFooter } from '@nemu/ui/components/dialog'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import { PlusIcon, WorkflowIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
    type ReactNode,
    useCallback,
    useEffect,
    useId,
    useMemo,
    useState,
} from 'react'
import { EmptyState, LoadFailed } from '~/components/states'
import { useLastKnown } from '~/lib/use-last-known'
import {
    useConnected,
    useOnConnect,
    useOnReconnect,
} from '~/lib/use-on-reconnect'
import { failureText, useHomeClock } from './automations-gate'
import {
    PartFieldset,
    SelectField,
    TextInput,
    WeekdayPicker,
} from './form-controls'

const {
    fields: FIELDS,
    offsets: OFFSETS,
    timePoints: TIME_POINTS,
} = automationCopy

type Option = { value: string; label: string; disabled?: boolean }

type EditorProps = {
    onSaved: (saved: Automation) => void
    onCancel: () => void
    onSaving?: (saving: boolean) => void
    onChanged?: (changed: boolean) => void
}

export function NewAutomation() {
    const router = useRouter()
    return (
        <AutomationEditor
            onCancel={() => router.push('/automations')}
            onSaved={(saved) => router.push(`/automations/${saved.id}`)}
        />
    )
}

function AutomationEditor({
    automation,
    ...props
}: EditorProps & { automation?: Automation }) {
    const connected = useConnected()
    const read = useStateFields()
    useOnReconnect(read.reload)
    const fields = useLastKnown(read.state === 'loaded' ? read.fields : null)
    const { devices } = useDevices()
    const { timezone, location } = useHomeClock()

    const context = useMemo<AutomationContext | null>(() => {
        if (fields === null || devices === undefined) return null
        return {
            fields,
            ...deviceLookup(devices, automation),
            timezone: timezone.timezone,
            hasLocation: location !== null,
        }
    }, [automation, fields, devices, timezone.timezone, location])

    if (context === null) {
        if (!connected) return null
        return read.state === 'failed' ? (
            <LoadFailed
                error={failureText(read.error)}
                onRetry={read.reload}
                title={failureTitle.loadDeviceFields}
            />
        ) : (
            <Skeleton className="h-64 w-full" />
        )
    }
    return <EditorForm automation={automation} context={context} {...props} />
}

export function EditAutomation({
    automationId,
    ...props
}: EditorProps & { automationId: string }) {
    const { getAutomation } = useController()
    const [automation, setAutomation] = useState<Automation | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [gone, setGone] = useState(false)
    const connected = useConnected()

    const load = useCallback(async () => {
        try {
            const loaded = await getAutomation(automationId)
            setAutomation((was) => was ?? loaded)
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

    useOnConnect(load)

    if (automation === null) {
        if (gone) {
            return (
                <EmptyState
                    icon={WorkflowIcon}
                    title={automationCopy.deleted}
                />
            )
        }
        if (!connected) return null
        return error ? (
            <LoadFailed
                error={error}
                onRetry={load}
                title={failureTitle.loadAutomation}
            />
        ) : (
            <Skeleton className="h-64 w-full" />
        )
    }
    return <AutomationEditor automation={automation} {...props} />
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
    onSaved,
    onCancel,
    onSaving,
    onChanged,
}: EditorProps & {
    automation?: Automation
    context: AutomationContext
}) {
    const nameId = useId()
    const enabledId = useId()
    const {
        draft,
        changed,
        change: update,
        problems,
        conflict,
        saving,
        refusal,
        save,
        startFromTheirs,
    } = useAutomationDraft(automation, context, onSaved)

    const connected = useConnected()
    const submit = automation ? automationCopy.save : automationCopy.create
    const { triggers, conditions, actions } = draft
    const Section = automation ? PlainSection : CardSection

    useEffect(() => {
        onChanged?.(changed)
        return () => onChanged?.(false)
    }, [changed, onChanged])

    async function submitDraft() {
        onSaving?.(true)
        await save()
        onSaving?.(false)
    }

    const submitButton = (
        <Button
            busy={saving}
            disabled={
                saving ||
                !connected ||
                problems.length > 0 ||
                conflict === 'deleted'
            }
            type="submit"
        >
            {saving ? submit.busy : submit.action}
        </Button>
    )
    const cancelButton = (
        <Button
            disabled={saving}
            onClick={onCancel}
            type="button"
            variant={automation ? 'outline' : 'ghost'}
        >
            Cancel
        </Button>
    )

    return (
        <form
            className="space-y-6 outline-none"
            onSubmit={(event) => {
                event.preventDefault()
                event.currentTarget.focus({ preventScroll: true })
                void submitDraft()
            }}
            tabIndex={-1}
        >
            <Section>
                <div className="space-y-2">
                    <label
                        className="block font-medium text-sm"
                        htmlFor={nameId}
                    >
                        {automationCopy.name}
                    </label>
                    <Input
                        className="max-w-md"
                        id={nameId}
                        maxLength={100}
                        onChange={(event) =>
                            update({ name: event.target.value })
                        }
                        placeholder={automationCopy.namePlaceholder}
                        value={draft.name}
                    />
                    <p className="text-muted-foreground text-xs">
                        {context.timezone ? (
                            `Times are in ${context.timezone}.`
                        ) : (
                            <>
                                {automationCopy.needsTimezone}{' '}
                                <HomeSettingsLink />
                            </>
                        )}
                        {context.timezone && !context.hasLocation ? (
                            <>
                                {' '}
                                {automationCopy.needsLocation}{' '}
                                <HomeSettingsLink />
                            </>
                        ) : null}
                    </p>
                    <div className="flex items-center gap-2 pt-2">
                        <Switch
                            checked={draft.enabled}
                            id={enabledId}
                            onCheckedChange={(enabled) => update({ enabled })}
                        />
                        <label className="text-sm" htmlFor={enabledId}>
                            {automationCopy.enabled}
                        </label>
                    </div>
                </div>
            </Section>

            <Parts
                copy={automationCopy.triggers}
                count={triggers.length}
                limit={AUTOMATION_LIMITS.triggers}
                noun="trigger"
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
                Section={Section}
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
            </Parts>

            <Parts
                copy={automationCopy.conditions}
                count={conditions.length}
                limit={AUTOMATION_LIMITS.conditions}
                noun="condition"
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
                Section={Section}
            >
                {conditions.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                        {automationCopy.conditions.empty}
                    </p>
                ) : null}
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
            </Parts>

            <Parts
                copy={automationCopy.actions}
                count={actions.length}
                limit={AUTOMATION_LIMITS.actions}
                noun="action"
                onAdd={() =>
                    update({ actions: [...actions, newAction(context)] })
                }
                Section={Section}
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
            </Parts>

            <p className="text-muted-foreground text-sm">
                {automationCopy.limits}
            </p>

            {problems.length > 0 ? (
                <Notice title={automationCopy.problems}>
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
                    description={automationCopy.conflict.deleted.description}
                    role="alert"
                    title={automationCopy.conflict.deleted.title}
                    tone="warning"
                />
            ) : conflict === 'changed' ? (
                <Notice
                    action={
                        <Button
                            disabled={saving || !connected}
                            onClick={() => void startFromTheirs()}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {automationCopy.conflict.changed.action}
                        </Button>
                    }
                    description={automationCopy.conflict.changed.description}
                    role="alert"
                    title={automationCopy.conflict.changed.title}
                    tone="warning"
                />
            ) : null}
            {refusal ? (
                <Notice
                    description={refusal}
                    title={
                        automation
                            ? failureTitle.saveAutomation
                            : failureTitle.createAutomation
                    }
                    tone="destructive"
                />
            ) : null}
            {automation ? (
                <DialogFooter>
                    {cancelButton}
                    {submitButton}
                </DialogFooter>
            ) : (
                <div className="flex gap-2">
                    {submitButton}
                    {cancelButton}
                </div>
            )}
        </form>
    )
}

type SectionProps = {
    title?: string
    description?: string
    children: ReactNode
}

function CardSection({ title, description, children }: SectionProps) {
    return (
        <Card>
            {title ? (
                <CardHeader>
                    <CardTitle>{title}</CardTitle>
                    <CardDescription>{description}</CardDescription>
                </CardHeader>
            ) : null}
            <CardContent className="space-y-3">{children}</CardContent>
        </Card>
    )
}

function PlainSection({ title, description, children }: SectionProps) {
    return (
        <section className="space-y-3">
            {title ? (
                <div className="space-y-1">
                    <h3 className="font-medium text-base">{title}</h3>
                    <p className="text-muted-foreground text-sm">
                        {description}
                    </p>
                </div>
            ) : null}
            {children}
        </section>
    )
}

function Parts({
    Section,
    copy,
    noun,
    count,
    limit,
    onAdd,
    children,
}: {
    Section: (props: SectionProps) => ReactNode
    copy: { title: string; description: string; add: string }
    noun: string
    count: number
    limit: number
    onAdd: () => void
    children: ReactNode
}) {
    const full = count >= limit
    return (
        <Section description={copy.description} title={copy.title}>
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
                    {copy.add}
                </Button>
                {full ? (
                    <p className="text-muted-foreground text-xs">
                        An Automation can have up to {limit} {noun}s.
                    </p>
                ) : null}
            </div>
        </Section>
    )
}

const SUN_EVENTS: Option[] = [
    { value: 'sunrise', label: TIME_POINTS.sunrise },
    { value: 'sunset', label: TIME_POINTS.sunset },
]

const DIRECTIONS: Option[] = [
    { value: 'at', label: OFFSETS.at },
    { value: 'before', label: OFFSETS.before },
    { value: 'after', label: OFFSETS.after },
]

function SunOffset({
    offsetMinutes,
    which,
    onChange,
}: {
    offsetMinutes: number
    which?: string
    onChange: (offsetMinutes: number) => void
}) {
    const { direction, minutes, changeDirection, changeMinutes } = useSunOffset(
        offsetMinutes,
        onChange
    )
    return (
        <>
            <SelectField
                label={which ? `${which} offset` : FIELDS.offset}
                onChange={(next) => changeDirection(next as SunDirection)}
                options={DIRECTIONS}
                value={direction}
            />
            {direction === 'at' ? null : (
                <NumberInput
                    label={which ? `${which} minutes` : FIELDS.minutes}
                    onChange={changeMinutes}
                    value={minutes}
                />
            )}
        </>
    )
}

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
            removeLabel={`Remove trigger ${index + 1}`}
        >
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                    label={FIELDS.type}
                    onChange={(kind) => {
                        if (kind === trigger.kind) return
                        onChange(
                            newTrigger(kind as TriggerInput['kind'], context)
                        )
                    }}
                    options={kindOptions(
                        triggerKinds(context),
                        trigger.kind,
                        automationCopy.triggerKinds
                    )}
                    value={trigger.kind}
                />
                {trigger.kind === 'time' || trigger.kind === 'oneOff' ? (
                    <>
                        {trigger.kind === 'oneOff' ? (
                            <TextInput
                                label={FIELDS.date}
                                onChange={(date) =>
                                    onChange({ ...trigger, date })
                                }
                                type="date"
                                value={trigger.date}
                            />
                        ) : null}
                        <TextInput
                            label={FIELDS.time}
                            onChange={(time) => onChange({ ...trigger, time })}
                            type="time"
                            value={trigger.time}
                        />
                    </>
                ) : null}
                {trigger.kind === 'sun' ? (
                    <>
                        <SelectField
                            label={FIELDS.event}
                            onChange={(event) =>
                                onChange({
                                    ...trigger,
                                    event: event as SunEvent,
                                })
                            }
                            options={SUN_EVENTS}
                            value={trigger.event}
                        />
                        <SunOffset
                            offsetMinutes={trigger.offsetMinutes}
                            onChange={(offsetMinutes) =>
                                onChange({ ...trigger, offsetMinutes })
                            }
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
                        onChange={(part) => onChange({ ...trigger, ...part })}
                        part={trigger}
                    />
                    <div className="grid gap-3 sm:grid-cols-2">
                        <NumberInput
                            hint={FIELDS.holdHint}
                            label={FIELDS.hold}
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
    onChange,
}: {
    context: AutomationContext
    part: Watched
    onChange: (part: Watched) => void
}) {
    const fields = observableFields(context, part.deviceId)
    const chosen = fields.find((candidate) => candidate.name === part.field)
    const numeric = chosen?.value.kind === 'numeric'
    const { match } = part
    return (
        <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
                label={FIELDS.device}
                onChange={(deviceId) =>
                    onChange(newStatePart(context, deviceId))
                }
                options={deviceOptions('watch', part.deviceId, context)}
                placeholder={FIELDS.chooseDevice}
                value={part.deviceId}
            />
            {part.deviceId ? (
                <SelectField
                    label={FIELDS.field}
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
                        label={FIELDS.match}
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
                            label: automationCopy.matchKinds[kind],
                        }))}
                        value={match.kind}
                    />
                    {match.kind === 'equals' ? (
                        <ValueControl
                            field={chosen}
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
                        <NumberInput
                            label={withUnit(FIELDS.value, chosen)}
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
                hint={range ? FIELDS.range(range) : undefined}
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
            removeLabel={`Remove condition ${index + 1}`}
        >
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                    label={FIELDS.type}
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
                        automationCopy.conditionKinds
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
                label={end ? FIELDS.endsAt : FIELDS.startsAt}
                onChange={(next) =>
                    onChange(
                        next === 'time'
                            ? { kind: 'time', time: windowTime(end) }
                            : {
                                  kind: 'sun',
                                  event: next as SunEvent,
                                  offsetMinutes:
                                      point.kind === 'sun'
                                          ? point.offsetMinutes
                                          : 0,
                              }
                    )
                }
                options={[
                    { value: 'time', label: TIME_POINTS.time },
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
                <SunOffset
                    offsetMinutes={point.offsetMinutes}
                    onChange={(offsetMinutes) =>
                        onChange({ ...point, offsetMinutes })
                    }
                    which={which}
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
    const setField = (field: string, value: unknown) =>
        onChange({
            ...action,
            payload: withActionField(action.payload, field, value),
        })
    return (
        <PartFieldset
            legend={`Action ${index + 1}`}
            onRemove={onRemove}
            removeLabel={`Remove action ${index + 1}`}
        >
            <div className="grid gap-3 sm:grid-cols-2">
                <SelectField
                    label={FIELDS.device}
                    onChange={(deviceId) =>
                        onChange(newAction(context, deviceId))
                    }
                    options={deviceOptions('set', action.deviceId, context)}
                    placeholder={FIELDS.chooseDevice}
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
                    label={fieldLabel(field.name)}
                    onChange={onChange}
                    value={value}
                />
            ) : null}
        </div>
    )
}
