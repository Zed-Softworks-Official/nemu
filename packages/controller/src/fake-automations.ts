/**
 * The Automation side of a `FakeController` (NEM-410): Automations, runs, the
 * attention summary, the Home timezone and the Home location, with the
 * Controller's refusal codes from the wire contract. Runs finish at once;
 * script each action's Command outcome with `actionOutcome`.
 */
import {
    type AccountRef,
    ApiError,
    type AttentionItem,
    AUTOMATION_ERROR_CODES,
    AUTOMATION_LIMITS,
    AUTOMATION_RUNS_PAGE_LIMIT,
    type Automation,
    type AutomationAttention,
    type AutomationInput,
    type AutomationRun,
    type AutomationRunsPage,
    type AutomationSummary,
    automationInputSchema,
    type CommandOutcome,
    type Condition,
    type Device,
    type DeviceEvent,
    type DeviceStateFields,
    type HomeLocation,
    type HomeTimezone,
    type NeedsAttention,
    type RunOutcome,
    roundCoordinate,
    type SessionRole,
    type StateField,
    type Trigger,
    type TriggerInput,
} from '@nemu/protocol'

/** What the fake needs from its Controller. */
export type FakeAutomationHost = {
    devices(): Device[]
    role(): SessionRole
    emit(event: DeviceEvent): void
}

type ActionOutcome = { outcome: CommandOutcome; errorCode: string | null }

function refuse(code: string, message: string, details?: unknown): ApiError {
    return new ApiError(code, message, 400, details)
}

function now(): string {
    return new Date().toISOString()
}

/**
 * Now, or just after `previous` when that is not earlier: each change gets
 * a new `updatedAt`, as Core's microsecond clock gives it, so a client can
 * compare versions by it.
 */
function changedAfter(previous: string): string {
    const at = Date.now()
    const before = Date.parse(previous)
    return new Date(at > before ? at : before + 1).toISOString()
}

function knownTimezone(timezone: string): boolean {
    try {
        new Intl.DateTimeFormat('en', { timeZone: timezone })
        return true
    } catch {
        return false
    }
}

/** Now as `YYYY-MM-DDTHH:MM` on the clock of `timezone`. */
function localNow(timezone: string): string {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-CA', {
            timeZone: timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        })
            .formatToParts(new Date())
            .map((part) => [part.type, part.value])
    )
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`
}

function usesClock(input: AutomationInput): boolean {
    return (
        input.triggers.some((trigger) => trigger.kind !== 'state') ||
        input.conditions.some((condition) => condition.kind !== 'state')
    )
}

function compare(a: string, b: string): number {
    if (a === b) return 0
    return a < b ? -1 : 1
}

function usesSun(
    triggers: TriggerInput[],
    conditions: Condition[] | AutomationInput['conditions']
): boolean {
    return (
        triggers.some((trigger) => trigger.kind === 'sun') ||
        conditions.some(
            (condition) =>
                condition.kind === 'timeWindow' &&
                (condition.start.kind === 'sun' || condition.end.kind === 'sun')
        )
    )
}

function defaultStateFields(device: Device): StateField[] {
    const state = device.state?.state
    if (state !== 'ON' && state !== 'OFF') return []
    return [
        {
            name: 'state',
            observable: true,
            settable: true,
            value: { kind: 'enum', values: ['ON', 'OFF'] },
        },
    ]
}

function runOutcome(actions: ActionOutcome[]): RunOutcome {
    const confirmed = actions.filter(
        ({ outcome }) => outcome === 'confirmed'
    ).length
    if (confirmed === actions.length) return 'succeeded'
    return confirmed === 0 ? 'failed' : 'partlyFailed'
}

export class FakeAutomations {
    /** The Home timezone, or null when never set. */
    timezone: string | null = null
    /** A timezone change waiting for the next local midnight. */
    nextTimezone: HomeTimezone['next'] = null
    /** When a timezone change applies. Core uses the next local midnight. */
    nextLocalMidnight: () => string = () => {
        const midnight = new Date()
        midnight.setUTCHours(24, 0, 0, 0)
        return midnight.toISOString()
    }
    location: HomeLocation | null = null
    /** Set while Time triggers are paused for an untrustworthy clock. */
    schedulesPaused: { since: string | null } | null = null
    /** The caller, as Core records creators, editors and Run now. */
    caller: AccountRef = { accountId: 'account-1', name: 'Fake Account' }
    membershipId = 'membership-1'
    /** Scripts each action's final Command outcome. Defaults to confirmed. */
    actionOutcome: (action: {
        deviceId: string
        payload: Record<string, unknown>
    }) => ActionOutcome = () => ({ outcome: 'confirmed', errorCode: null })
    /**
     * Set to refuse saves the fake can't judge, like a field the Device
     * doesn't accept (`field_not_settable`).
     */
    saveRefusal: ((input: AutomationInput) => ApiError | null) | null = null
    /**
     * Each Device's state fields, by Device id. A Device not here gets an
     * on/off `state` when it reports one, as Core describes a switch.
     */
    readonly stateFields = new Map<string, StateField[]>()
    /** Automation, timezone and location requests that reached the Controller. */
    readonly requests: Array<{ type: string; via: 'lan' | 'relay' }> = []
    /** Commands Automation runs sent, in order. */
    readonly commands: Array<{
        deviceId: string
        payload: Record<string, unknown>
        commandId: string
    }> = []

    private readonly automations = new Map<string, Automation>()
    /** Each Automation's runs, newest first. */
    private readonly runs = new Map<string, AutomationRun[]>()
    private readonly host: FakeAutomationHost

    /** Set while pushes are lost, as when Core falls behind. */
    private dropping = false

    constructor(host: FakeAutomationHost) {
        this.host = host
    }

    /**
     * Makes `change` without its pushes reaching clients, as when Core's
     * watches fall behind, then tells clients so with `homeEventsMissed`
     * (NEM-440).
     */
    losePushes<T>(change: () => T): T {
        this.dropping = true
        try {
            return change()
        } finally {
            this.dropping = false
            this.host.emit({ type: 'homeEventsMissed' })
        }
    }

    private push(event: DeviceEvent): void {
        if (!this.dropping) this.host.emit(event)
    }

    /** Every Automation, as `listAutomations` orders them. */
    list(): AutomationSummary[] {
        return [...this.automations.values()]
            .sort(
                (a, b) =>
                    a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
                    a.id.localeCompare(b.id)
            )
            .map((automation) => this.summary(automation))
    }

    get(automationId: string): Automation {
        return structuredClone(this.require(automationId))
    }

    create(input: AutomationInput): Automation {
        if (this.automations.size >= AUTOMATION_LIMITS.automations) {
            throw refuse(
                AUTOMATION_ERROR_CODES.tooManyAutomations,
                `A Home can have ${AUTOMATION_LIMITS.automations} Automations`,
                { limit: AUTOMATION_LIMITS.automations }
            )
        }
        const at = now()
        const automation = this.build(crypto.randomUUID(), input, {
            createdBy: this.caller,
            createdAt: at,
        })
        this.automations.set(automation.id, automation)
        this.changed(automation.id, 'created')
        return structuredClone(automation)
    }

    update(automationId: string, input: AutomationInput): Automation {
        const current = this.require(automationId)
        const automation = this.build(automationId, input, current)
        automation.updatedAt = changedAfter(current.updatedAt)
        this.automations.set(automationId, automation)
        this.changed(automationId, 'updated')
        return structuredClone(automation)
    }

    delete(automationId: string): void {
        this.require(automationId)
        this.automations.delete(automationId)
        this.runs.delete(automationId)
        this.changed(automationId, 'deleted')
    }

    setEnabled(automationId: string, enabled: boolean): Automation {
        const automation = this.require(automationId)
        if (enabled) this.refuseOneOffsPassed(automation.triggers)
        automation.enabled = enabled
        automation.lastEditedBy = this.caller
        automation.updatedAt = changedAfter(automation.updatedAt)
        this.changed(automationId, 'updated')
        return structuredClone(automation)
    }

    /** Run now: skips conditions, sends every action, and finishes at once. */
    runNow(automationId: string): AutomationRun {
        const automation = this.require(automationId)
        const at = now()
        const base = {
            id: crypto.randomUUID(),
            automationId,
            startedBy: {
                kind: 'runNow' as const,
                membershipId: this.membershipId,
                by: this.caller,
            },
            chainDepth: 1,
            dueAt: at,
            finishedAt: at,
        }
        const needs = automation.needsAttention
        if (needs) {
            return this.recordRun({
                ...base,
                ranAt: null,
                result: 'skipped',
                skipReason: needs.reason,
                outcome: null,
                actions: [],
            })
        }
        const outcomes = automation.actions.map((action, position) => {
            this.commands.push({
                deviceId: action.deviceId,
                payload: structuredClone(action.payload),
                commandId: `automation:${automationId}:${base.id}:${position}`,
            })
            return this.actionOutcome({
                deviceId: action.deviceId,
                payload: action.payload,
            })
        })
        return this.recordRun({
            ...base,
            ranAt: at,
            result: 'onTime',
            skipReason: null,
            outcome: runOutcome(outcomes),
            actions: automation.actions.map((action, position) => ({
                position,
                deviceId: action.deviceId,
                deviceName: action.deviceName,
                commandId: `automation:${automationId}:${base.id}:${position}`,
                ...(outcomes[position] as ActionOutcome),
            })),
        })
    }

    /**
     * Records a run as the engine would, newest first, and pushes it when
     * final. Use it to script skipped or late runs.
     * @internal
     */
    recordRun(run: AutomationRun): AutomationRun {
        this.require(run.automationId)
        const runs = this.runs.get(run.automationId) ?? []
        this.runs.set(run.automationId, [structuredClone(run), ...runs])
        if (run.outcome !== 'pending') {
            this.push({
                type: 'automationRunFinished',
                automationId: run.automationId,
                runId: run.id,
            })
        }
        return structuredClone(run)
    }

    listRuns(
        automationId: string,
        page: { cursor?: string; limit?: number } = {}
    ): AutomationRunsPage {
        this.require(automationId)
        const runs = this.runs.get(automationId) ?? []
        const limit = page.limit ?? AUTOMATION_RUNS_PAGE_LIMIT
        let start = 0
        if (page.cursor !== undefined) {
            const after = runs.findIndex((run) => run.id === page.cursor)
            if (after < 0) {
                throw refuse(
                    AUTOMATION_ERROR_CODES.invalidCursor,
                    'That page of runs is no longer available'
                )
            }
            start = after + 1
        }
        const slice = runs.slice(start, start + limit)
        const more = start + limit < runs.length
        return {
            runs: structuredClone(slice),
            nextCursor: more ? (slice.at(-1)?.id ?? null) : null,
        }
    }

    /** The attention summary for the caller's role (wire contract). */
    attention(): AutomationAttention {
        const items: AttentionItem[] = []
        const schedules = [...this.automations.values()].some(
            (automation) => automation.enabled && usesClock(automation)
        )
        if (this.schedulesPaused && schedules && this.host.role() === 'owner') {
            items.push({
                kind: 'schedulesPaused',
                since: this.schedulesPaused.since,
            })
        }
        const runItems: (AttentionItem & { at: string })[] = []
        const needs: AttentionItem[] = []
        // Core orders by name, ignoring case, then id; runs at the same
        // instant keep that order.
        const byName = [...this.automations.values()].sort(
            (a, b) =>
                compare(a.name.toLowerCase(), b.name.toLowerCase()) ||
                compare(a.id, b.id)
        )
        for (const automation of byName) {
            const latest = (this.runs.get(automation.id) ?? []).find(
                (run) =>
                    run.outcome !== 'pending' &&
                    run.skipReason !== 'conditionNotMet'
            )
            const base = {
                automationId: automation.id,
                automationName: automation.name,
            }
            if (latest?.result === 'skipped' && latest.skipReason) {
                runItems.push({
                    kind: 'runSkipped',
                    ...base,
                    runId: latest.id,
                    at: latest.dueAt,
                    skipReason: latest.skipReason,
                })
            } else if (
                latest &&
                (latest.outcome === 'failed' ||
                    latest.outcome === 'partlyFailed')
            ) {
                runItems.push({
                    kind: 'runFailed',
                    ...base,
                    runId: latest.id,
                    at: latest.finishedAt ?? latest.dueAt,
                    outcome: latest.outcome,
                })
            }
            if (automation.needsAttention) {
                needs.push({
                    kind: 'needsAttention',
                    ...base,
                    needsAttention: structuredClone(automation.needsAttention),
                })
            }
        }
        runItems.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        return {
            items: [...items, ...runItems, ...needs],
            timezone: this.timezone,
        }
    }

    homeTimezone(): HomeTimezone {
        return {
            timezone: this.timezone,
            next: structuredClone(this.nextTimezone),
        }
    }

    setTimezone(timezone: string): HomeTimezone {
        this.requireOwner()
        if (!knownTimezone(timezone)) {
            throw refuse(
                AUTOMATION_ERROR_CODES.invalidTimezone,
                `${timezone} is not a timezone`
            )
        }
        const before = JSON.stringify(this.homeTimezone())
        if (this.timezone === null) {
            this.timezone = timezone
        } else {
            this.nextTimezone =
                timezone === this.timezone
                    ? null
                    : { timezone, effectiveFrom: this.nextLocalMidnight() }
        }
        const after = this.homeTimezone()
        if (JSON.stringify(after) !== before) {
            this.push({ type: 'homeTimezoneChanged' })
        }
        return after
    }

    setLocation(location: HomeLocation): HomeLocation {
        this.requireOwner()
        const rounded = {
            latitude: roundCoordinate(location.latitude),
            longitude: roundCoordinate(location.longitude),
        }
        if (
            !Number.isFinite(rounded.latitude) ||
            !Number.isFinite(rounded.longitude) ||
            Math.abs(rounded.latitude) > 90 ||
            Math.abs(rounded.longitude) > 180
        ) {
            throw refuse(
                AUTOMATION_ERROR_CODES.invalidLocation,
                'That is not a place on Earth'
            )
        }
        const changed =
            this.location?.latitude !== rounded.latitude ||
            this.location?.longitude !== rounded.longitude
        this.location = rounded
        if (changed) this.push({ type: 'homeLocationChanged' })
        return { ...rounded }
    }

    /** Clears the location; sun Automations then need attention. */
    clearLocation(): void {
        this.requireOwner()
        if (this.location === null) return
        this.location = null
        this.push({ type: 'homeLocationChanged' })
        for (const automation of this.automations.values()) {
            if (!usesSun(automation.triggers, automation.conditions)) continue
            automation.needsAttention = { reason: 'homeLocationMissing' }
            this.changed(automation.id, 'updated')
        }
    }

    private build(
        id: string,
        input: AutomationInput,
        origin: Pick<Automation, 'createdBy' | 'createdAt'>
    ): Automation {
        this.validate(input)
        const at = now()
        const triggers: Trigger[] = input.triggers.map((trigger) =>
            trigger.kind === 'state'
                ? {
                      ...trigger,
                      id: trigger.id ?? crypto.randomUUID(),
                      deviceName: this.deviceName(trigger.deviceId),
                      holdMinutes: trigger.holdMinutes ?? null,
                  }
                : { ...trigger, id: trigger.id ?? crypto.randomUUID() }
        )
        const conditions: Condition[] = input.conditions.map((condition) =>
            condition.kind === 'state'
                ? {
                      ...condition,
                      deviceName: this.deviceName(condition.deviceId),
                  }
                : condition
        )
        return structuredClone({
            id,
            name: input.name.trim(),
            enabled: input.enabled,
            // Saving a valid Automation clears what needed attention.
            needsAttention: null,
            createdBy: origin.createdBy,
            lastEditedBy: this.caller,
            createdAt: origin.createdAt,
            updatedAt: at,
            triggers,
            conditions,
            actions: input.actions.map((action) => ({
                ...action,
                deviceName: this.deviceName(action.deviceId),
            })),
        })
    }

    private validate(input: AutomationInput): void {
        const limits = [
            ['triggers', AUTOMATION_ERROR_CODES.tooManyTriggers],
            ['conditions', AUTOMATION_ERROR_CODES.tooManyConditions],
            ['actions', AUTOMATION_ERROR_CODES.tooManyActions],
        ] as const
        for (const [part, code] of limits) {
            if (input[part].length > AUTOMATION_LIMITS[part]) {
                throw refuse(
                    code,
                    `An Automation can have ${AUTOMATION_LIMITS[part]} ${part}`,
                    { limit: AUTOMATION_LIMITS[part] }
                )
            }
        }
        if (!automationInputSchema.safeParse(input).success) {
            throw refuse(
                AUTOMATION_ERROR_CODES.invalid,
                'This Automation is not valid'
            )
        }
        if (usesClock(input) && this.timezone === null) {
            throw refuse(
                AUTOMATION_ERROR_CODES.homeTimezoneRequired,
                'Set the Home timezone first'
            )
        }
        if (usesSun(input.triggers, input.conditions) && !this.location) {
            throw refuse(
                AUTOMATION_ERROR_CODES.homeLocationRequired,
                'Set the Home location first'
            )
        }
        const referenced = [
            ...input.triggers.flatMap((trigger) =>
                trigger.kind === 'state' ? [trigger.deviceId] : []
            ),
            ...input.conditions.flatMap((condition) =>
                condition.kind === 'state' ? [condition.deviceId] : []
            ),
            ...input.actions.map((action) => action.deviceId),
        ]
        const known = new Set(this.host.devices().map((device) => device.id))
        const missing = referenced.find((deviceId) => !known.has(deviceId))
        if (missing) {
            throw refuse(
                AUTOMATION_ERROR_CODES.deviceNotFound,
                'That Device is not in this Home',
                { deviceId: missing }
            )
        }
        this.refuseThresholdOnText(input)
        if (input.enabled) this.refuseOneOffsPassed(input.triggers)
        const refusal = this.saveRefusal?.(input)
        if (refusal) throw refusal
    }

    /**
     * Turning on an Automation whose only triggers are one-offs that have
     * passed is refused, as Core does (story 14).
     */
    private refuseOneOffsPassed(triggers: readonly TriggerInput[]): void {
        if (this.timezone === null || triggers.length === 0) return
        const current = localNow(this.timezone)
        const passed = triggers.every(
            (trigger) =>
                trigger.kind === 'oneOff' &&
                `${trigger.date}T${trigger.time}` <= current
        )
        if (passed) {
            throw refuse(
                AUTOMATION_ERROR_CODES.oneOffPassed,
                "This one-off's time has passed. Pick a later time to turn it on"
            )
        }
    }

    /** `above` and `below` compare numbers, as Core checks (NEM-437). */
    private refuseThresholdOnText(input: AutomationInput): void {
        const watched = [...input.triggers, ...input.conditions].flatMap(
            (part) => (part.kind === 'state' ? [part] : [])
        )
        for (const { deviceId, field, match } of watched) {
            if (match.kind === 'equals') continue
            const device = this.host
                .devices()
                .find((candidate) => candidate.id === deviceId)
            const fields = device
                ? (this.stateFields.get(deviceId) ?? defaultStateFields(device))
                : []
            const known = fields.find((candidate) => candidate.name === field)
            if (known && known.value.kind !== 'numeric') {
                throw refuse(
                    AUTOMATION_ERROR_CODES.fieldNotNumeric,
                    `${field} is not a number, so it has no above or below`,
                    { deviceId, field }
                )
            }
        }
    }

    private summary(automation: Automation): AutomationSummary {
        const [last] = this.runs.get(automation.id) ?? []
        return structuredClone({
            id: automation.id,
            name: automation.name,
            enabled: automation.enabled,
            needsAttention: automation.needsAttention,
            triggerKinds: automation.triggers.map((trigger) => trigger.kind),
            firstTrigger: automation.triggers[0] as Trigger,
            conditionCount: automation.conditions.length,
            actionCount: automation.actions.length,
            lastRun: last
                ? {
                      id: last.id,
                      dueAt: last.dueAt,
                      ranAt: last.ranAt,
                      result: last.result,
                      skipReason: last.skipReason,
                      outcome: last.outcome,
                  }
                : null,
            updatedAt: automation.updatedAt,
        })
    }

    /**
     * Marks an Automation as needing attention, as Core does when a Device
     * is removed.
     * @internal
     */
    markNeedsAttention(automationId: string, needs: NeedsAttention): void {
        this.require(automationId).needsAttention = structuredClone(needs)
        this.changed(automationId, 'updated')
    }

    /** Every Device's state fields, as `listDeviceStateFields` lists them. */
    deviceStateFields(): DeviceStateFields[] {
        return this.host.devices().map((device) => ({
            deviceId: device.id,
            fields: structuredClone(
                this.stateFields.get(device.id) ?? defaultStateFields(device)
            ),
        }))
    }

    private deviceName(deviceId: string): string {
        return (
            this.host.devices().find((device) => device.id === deviceId)
                ?.name ?? deviceId
        )
    }

    private require(automationId: string): Automation {
        const automation = this.automations.get(automationId)
        if (!automation) {
            throw new ApiError(
                AUTOMATION_ERROR_CODES.notFound,
                'That Automation is not in this Home',
                404
            )
        }
        return automation
    }

    private requireOwner(): void {
        if (this.host.role() !== 'owner') {
            throw new ApiError(
                AUTOMATION_ERROR_CODES.ownerRequired,
                'Only the home owner can do that',
                403
            )
        }
    }

    private changed(
        automationId: string,
        change: 'created' | 'updated' | 'deleted'
    ): void {
        this.push({ type: 'automationChanged', automationId, change })
    }
}
