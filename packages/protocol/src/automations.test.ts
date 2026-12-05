import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    AUTOMATION_LIMITS,
    AUTOMATION_READ_REQUESTS,
    automationInputSchema,
    automationSchema,
    roundCoordinate,
} from './automations.ts'
import {
    capabilityWatchPushSchema,
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'
import { deviceEventSchema } from './events.ts'

const LAMP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a01'
const DOOR = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a02'
const AUTOMATION = '0b7e6a30-11f1-4b8f-a3a1-5d6a3c2b9e10'
const TRIGGER = '0b7e6a30-11f1-4b8f-a3a1-5d6a3c2b9e11'
const RUN = '0b7e6a30-11f1-4b8f-a3a1-5d6a3c2b9e12'
const AT = '2026-12-04T07:00:00Z'

const timeTrigger = {
    kind: 'time',
    time: '07:00',
    weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'],
}
const lampOn = { deviceId: LAMP, payload: { state: 'ON', brightness: 102 } }

function input(overrides: Record<string, unknown> = {}) {
    return {
        name: 'Porch light at sunset',
        enabled: true,
        triggers: [timeTrigger],
        conditions: [],
        actions: [lampOn],
        ...overrides,
    }
}

function accepts(value: unknown): boolean {
    return automationInputSchema.safeParse(value).success
}

function repeat<T>(item: T, count: number): T[] {
    return Array.from({ length: count }, () => item)
}

describe('Automation triggers (NEM-410)', () => {
    it('reads a time of day on a weekday set', () => {
        assert.ok(accepts(input()))
        for (const time of ['00:00', '23:59']) {
            assert.ok(accepts(input({ triggers: [{ ...timeTrigger, time }] })))
        }
        for (const time of ['24:00', '7:00', '07:00:00', '07:60', '']) {
            assert.equal(
                accepts(input({ triggers: [{ ...timeTrigger, time }] })),
                false,
                time
            )
        }
        for (const weekdays of [[], ['mon', 'mon'], ['monday']]) {
            assert.equal(
                accepts(input({ triggers: [{ ...timeTrigger, weekdays }] })),
                false,
                JSON.stringify(weekdays)
            )
        }
    })

    it('reads a one-off local date and time', () => {
        const oneOff = { kind: 'oneOff', date: '2026-12-24', time: '18:30' }
        assert.ok(accepts(input({ triggers: [oneOff] })))
        for (const date of ['2026-02-30', '2026-12-24T18:30', '24/12/2026']) {
            assert.equal(
                accepts(input({ triggers: [{ ...oneOff, date }] })),
                false,
                date
            )
        }
    })

    it('reads sunrise or sunset with a signed offset of up to three hours', () => {
        for (const offsetMinutes of [-180, -30, 0, 45, 180]) {
            assert.ok(
                accepts(
                    input({
                        triggers: [
                            { kind: 'sun', event: 'sunset', offsetMinutes },
                        ],
                    })
                ),
                String(offsetMinutes)
            )
        }
        for (const offsetMinutes of [-181, 181, 1.5]) {
            assert.equal(
                accepts(
                    input({
                        triggers: [
                            { kind: 'sun', event: 'sunrise', offsetMinutes },
                        ],
                    })
                ),
                false,
                String(offsetMinutes)
            )
        }
        assert.equal(
            accepts(
                input({
                    triggers: [
                        { kind: 'sun', event: 'noon', offsetMinutes: 0 },
                    ],
                })
            ),
            false
        )
    })

    it('reads a State trigger on an equal value or a threshold, with an optional hold', () => {
        const opened = {
            kind: 'state',
            deviceId: DOOR,
            field: 'contact',
            match: { kind: 'equals', value: false },
        }
        const power = {
            kind: 'state',
            deviceId: LAMP,
            field: 'power',
            match: { kind: 'above', threshold: 100 },
            holdMinutes: 10,
        }
        const cold = {
            kind: 'state',
            deviceId: DOOR,
            field: 'temperature',
            match: { kind: 'below', threshold: 18.5 },
            holdMinutes: null,
        }
        assert.ok(accepts(input({ triggers: [opened, power, cold] })))
        for (const value of ['ON', 3, true]) {
            assert.ok(
                accepts(
                    input({
                        triggers: [
                            { ...opened, match: { kind: 'equals', value } },
                        ],
                    })
                )
            )
        }
        const refused = [
            { ...opened, match: { kind: 'equals', value: { on: true } } },
            { ...power, match: { kind: 'above', threshold: Number.NaN } },
            { ...power, holdMinutes: 0 },
            { ...power, holdMinutes: 1441 },
            { ...opened, field: '' },
            { ...opened, field: 'x'.repeat(65) },
            { ...opened, deviceId: 'lamp' },
        ]
        for (const trigger of refused) {
            assert.equal(
                accepts(input({ triggers: [trigger] })),
                false,
                JSON.stringify(trigger)
            )
        }
    })

    it('keeps a trigger id so a trigger keeps its history when edited', () => {
        const parsed = automationInputSchema.parse(
            input({ triggers: [{ ...timeTrigger, id: TRIGGER }] })
        )
        assert.equal(parsed.triggers[0]?.id, TRIGGER)
        assert.equal(
            accepts(
                input({
                    triggers: [
                        { ...timeTrigger, id: TRIGGER },
                        { ...timeTrigger, id: TRIGGER },
                    ],
                })
            ),
            false
        )
    })
})

describe('Automation conditions (NEM-410)', () => {
    it('reads a time window of fixed times or sun events, wrapping midnight', () => {
        const windows = [
            {
                start: { kind: 'time', time: '22:00' },
                end: { kind: 'time', time: '06:00' },
            },
            {
                start: { kind: 'sun', event: 'sunset', offsetMinutes: 0 },
                end: { kind: 'sun', event: 'sunrise', offsetMinutes: -15 },
            },
        ]
        for (const window of windows) {
            assert.ok(
                accepts(
                    input({ conditions: [{ kind: 'timeWindow', ...window }] })
                )
            )
        }
        const same = { kind: 'time', time: '08:00' }
        assert.equal(
            accepts(
                input({
                    conditions: [
                        { kind: 'timeWindow', start: same, end: same },
                    ],
                })
            ),
            false
        )
    })

    it('reads a weekday set and a Device state field', () => {
        assert.ok(
            accepts(
                input({
                    conditions: [
                        { kind: 'weekdays', weekdays: ['sat', 'sun'] },
                        {
                            kind: 'state',
                            deviceId: LAMP,
                            field: 'state',
                            match: { kind: 'equals', value: 'OFF' },
                        },
                    ],
                })
            )
        )
        assert.equal(
            accepts(
                input({ conditions: [{ kind: 'weekdays', weekdays: [] }] })
            ),
            false
        )
    })
})

describe('Automation actions (NEM-410)', () => {
    it('sets absolute values on one Device, like a direct Command', () => {
        assert.ok(
            accepts(
                input({
                    actions: [
                        lampOn,
                        { deviceId: DOOR, payload: { state: 'OFF' } },
                    ],
                })
            )
        )
    })

    it('refuses an empty payload and a toggle at any depth', () => {
        for (const payload of [
            {},
            { state: 'TOGGLE' },
            { state: 'toggle' },
            { outlets: [{ id: 1, state: 'TOGGLE' }] },
        ]) {
            assert.equal(
                accepts(input({ actions: [{ deviceId: LAMP, payload }] })),
                false,
                JSON.stringify(payload)
            )
        }
    })
})

describe('Automation limits (NEM-410)', () => {
    it('are 200 Automations, and 10 triggers, 10 conditions and 25 actions', () => {
        assert.deepEqual(AUTOMATION_LIMITS, {
            automations: 200,
            triggers: 10,
            conditions: 10,
            actions: 25,
        })
    })

    it('allows up to the limit in one Automation and refuses one more', () => {
        const weekend = { kind: 'weekdays', weekdays: ['sat'] }
        assert.ok(
            accepts(
                input({
                    triggers: repeat(timeTrigger, 10),
                    conditions: repeat(weekend, 10),
                    actions: repeat(lampOn, 25),
                })
            )
        )
        assert.equal(
            accepts(input({ triggers: repeat(timeTrigger, 11) })),
            false
        )
        assert.equal(accepts(input({ conditions: repeat(weekend, 11) })), false)
        assert.equal(accepts(input({ actions: repeat(lampOn, 26) })), false)
    })

    it('needs a trigger, an action and a name', () => {
        assert.equal(accepts(input({ triggers: [] })), false)
        assert.equal(accepts(input({ actions: [] })), false)
        assert.equal(accepts(input({ name: '   ' })), false)
        assert.equal(accepts(input({ name: 'x'.repeat(101) })), false)
        assert.equal(
            automationInputSchema.parse(input({ name: ' Porch ' })).name,
            'Porch'
        )
    })
})

const automation = {
    id: AUTOMATION,
    name: 'Hall light at night',
    enabled: true,
    needsAttention: null,
    createdBy: { accountId: 'user_1', name: 'Ada' },
    lastEditedBy: null,
    createdAt: AT,
    updatedAt: '2026-12-04T07:00:00.123456+00:00',
    triggers: [
        {
            id: TRIGGER,
            kind: 'state',
            deviceId: DOOR,
            deviceName: 'Front door',
            field: 'contact',
            match: { kind: 'equals', value: false },
            holdMinutes: null,
        },
    ],
    conditions: [
        {
            kind: 'state',
            deviceId: LAMP,
            deviceName: 'Hall lamp',
            field: 'state',
            match: { kind: 'equals', value: 'OFF' },
        },
    ],
    actions: [{ ...lampOn, deviceName: 'Hall lamp' }],
}

const skippedRun = {
    id: RUN,
    automationId: AUTOMATION,
    startedBy: { kind: 'trigger', triggerId: TRIGGER, triggerKind: 'state' },
    chainDepth: 1,
    dueAt: AT,
    ranAt: null,
    result: 'skipped',
    skipReason: 'conditionUnavailable',
    outcome: null,
    actions: [],
    finishedAt: AT,
}

const partlyFailedRun = {
    id: RUN,
    automationId: AUTOMATION,
    startedBy: {
        kind: 'runNow',
        membershipId: 'mem-1',
        by: { accountId: 'user_1', name: null },
    },
    chainDepth: 0,
    dueAt: AT,
    ranAt: AT,
    result: 'onTime',
    skipReason: null,
    outcome: 'partlyFailed',
    actions: [
        {
            position: 0,
            deviceId: LAMP,
            deviceName: 'Hall lamp',
            commandId: `automation:${AUTOMATION}:${RUN}:0`,
            outcome: 'confirmed',
            errorCode: null,
        },
        {
            position: 1,
            deviceId: DOOR,
            deviceName: 'Front door',
            commandId: `automation:${AUTOMATION}:${RUN}:1`,
            outcome: 'failed',
            errorCode: 'dispatch_expired',
        },
    ],
    finishedAt: AT,
}

describe('An Automation as the Controller sends it (NEM-410)', () => {
    it('carries its creator, last editor, ids and Device names', () => {
        assert.deepEqual(automationSchema.parse(automation), automation)
    })

    it('names what needs attention', () => {
        for (const needsAttention of [
            {
                reason: 'deviceRemoved',
                devices: [{ deviceId: LAMP, deviceName: 'Hall lamp' }],
            },
            { reason: 'homeLocationMissing' },
        ]) {
            assert.deepEqual(
                automationSchema.parse({ ...automation, needsAttention })
                    .needsAttention,
                needsAttention
            )
        }
        assert.equal(
            automationSchema.safeParse({
                ...automation,
                needsAttention: { reason: 'deviceRemoved', devices: [] },
            }).success,
            false
        )
    })
})

function request(body: Record<string, unknown>) {
    return controllerRequestSchema.parse(body)
}

function refusesRequest(body: Record<string, unknown>) {
    assert.equal(
        controllerRequestSchema.safeParse(body).success,
        false,
        JSON.stringify(body)
    )
}

function reply(body: Record<string, unknown>) {
    return controllerReplySchema.parse(body)
}

describe('Automation requests (NEM-410)', () => {
    it('lists, reads and deletes by id', () => {
        assert.deepEqual(request({ type: 'listAutomations' }), {
            type: 'listAutomations',
        })
        for (const type of [
            'getAutomation',
            'deleteAutomation',
            'runAutomationNow',
        ]) {
            assert.deepEqual(request({ type, automationId: AUTOMATION }), {
                type,
                automationId: AUTOMATION,
            })
            refusesRequest({ type })
            refusesRequest({ type, automationId: 'porch' })
        }
    })

    it('creates and updates a whole Automation', () => {
        assert.deepEqual(
            request({ type: 'createAutomation', automation: input() }),
            { type: 'createAutomation', automation: input() }
        )
        assert.deepEqual(
            request({
                type: 'updateAutomation',
                automationId: AUTOMATION,
                automation: input({ enabled: false }),
            }),
            {
                type: 'updateAutomation',
                automationId: AUTOMATION,
                automation: input({ enabled: false }),
            }
        )
        refusesRequest({
            type: 'createAutomation',
            automation: input({ actions: repeat(lampOn, 26) }),
        })
        refusesRequest({ type: 'updateAutomation', automation: input() })
    })

    it('enables or disables one', () => {
        assert.deepEqual(
            request({
                type: 'setAutomationEnabled',
                automationId: AUTOMATION,
                enabled: false,
            }),
            {
                type: 'setAutomationEnabled',
                automationId: AUTOMATION,
                enabled: false,
            }
        )
        refusesRequest({
            type: 'setAutomationEnabled',
            automationId: AUTOMATION,
        })
    })

    it('pages runs with an opaque cursor, ten at most', () => {
        assert.deepEqual(
            request({
                type: 'listAutomationRuns',
                automationId: AUTOMATION,
                cursor: 'c1',
                limit: 10,
            }),
            {
                type: 'listAutomationRuns',
                automationId: AUTOMATION,
                cursor: 'c1',
                limit: 10,
            }
        )
        assert.ok(
            request({ type: 'listAutomationRuns', automationId: AUTOMATION })
        )
        refusesRequest({
            type: 'listAutomationRuns',
            automationId: AUTOMATION,
            limit: 11,
        })
        refusesRequest({
            type: 'listAutomationRuns',
            automationId: AUTOMATION,
            cursor: '',
        })
    })

    it('reads the attention summary', () => {
        assert.deepEqual(request({ type: 'getAutomationAttention' }), {
            type: 'getAutomationAttention',
        })
    })
})

describe('Automation replies (NEM-410)', () => {
    it('lists Automations as summaries with their last run', () => {
        const summary = {
            id: AUTOMATION,
            name: automation.name,
            enabled: true,
            needsAttention: null,
            triggerKinds: ['state', 'time'],
            firstTrigger: automation.triggers[0],
            conditionCount: 1,
            actionCount: 1,
            lastRun: {
                id: RUN,
                dueAt: AT,
                ranAt: null,
                result: 'skipped',
                skipReason: 'missed',
                outcome: null,
            },
            updatedAt: AT,
        }
        const body = { type: 'automations', automations: [summary] }
        assert.deepEqual(reply(body), body)
    })

    it('answers one Automation, a deletion, and a run', () => {
        for (const body of [
            { type: 'automation', automation },
            { type: 'automationDeleted', automationId: AUTOMATION },
            { type: 'automationRun', run: partlyFailedRun },
            { type: 'automationRun', run: skippedRun },
        ]) {
            assert.deepEqual(reply(body), body)
        }
    })

    it('records every skip reason and Command outcome', () => {
        for (const skipReason of [
            'conditionNotMet',
            'conditionUnavailable',
            'missed',
            'chainDepthCap',
            'rateCap',
            'deviceRemoved',
            'homeLocationMissing',
        ]) {
            assert.ok(
                reply({
                    type: 'automationRun',
                    run: { ...skippedRun, skipReason },
                }),
                skipReason
            )
        }
        for (const outcome of [
            'pending_dispatch',
            'accepted',
            'confirmed',
            'rejected',
            'failed',
            'unconfirmed',
        ]) {
            const [first] = partlyFailedRun.actions
            assert.ok(
                reply({
                    type: 'automationRun',
                    run: {
                        ...partlyFailedRun,
                        outcome: 'pending',
                        finishedAt: null,
                        actions: [{ ...first, outcome }],
                    },
                }),
                outcome
            )
        }
    })

    it('pages runs', () => {
        const body = {
            type: 'automationRuns',
            automationId: AUTOMATION,
            runs: [partlyFailedRun, skippedRun],
            nextCursor: null,
        }
        assert.deepEqual(reply(body), body)
    })

    it('summarises what needs attention, with paused schedules for Owners', () => {
        const body = {
            type: 'automationAttention',
            items: [
                { kind: 'schedulesPaused', since: null },
                {
                    kind: 'runFailed',
                    automationId: AUTOMATION,
                    automationName: 'Hall light',
                    runId: RUN,
                    at: AT,
                    outcome: 'partlyFailed',
                },
                {
                    kind: 'runSkipped',
                    automationId: AUTOMATION,
                    automationName: 'Hall light',
                    runId: RUN,
                    at: AT,
                    skipReason: 'rateCap',
                },
                {
                    kind: 'needsAttention',
                    automationId: AUTOMATION,
                    automationName: 'Hall light',
                    needsAttention: { reason: 'homeLocationMissing' },
                },
            ],
            timezone: 'Europe/London',
        }
        assert.deepEqual(reply(body), body)
        assert.deepEqual(reply({ ...body, timezone: null }), {
            ...body,
            timezone: null,
        })
        // NEM-451: the Home timezone the banners show times in.
        const { timezone: _, ...without } = body
        assert.equal(controllerReplySchema.safeParse(without).success, false)
    })
})

describe('Home timezone and Home location (NEM-410)', () => {
    it('reads and sets the Home timezone', () => {
        assert.deepEqual(request({ type: 'getHomeTimezone' }), {
            type: 'getHomeTimezone',
        })
        assert.deepEqual(
            request({ type: 'setHomeTimezone', timezone: 'Europe/London' }),
            { type: 'setHomeTimezone', timezone: 'Europe/London' }
        )
        refusesRequest({ type: 'setHomeTimezone', timezone: '' })
        for (const body of [
            { type: 'homeTimezone', timezone: null, next: null },
            {
                type: 'homeTimezone',
                timezone: 'Europe/London',
                next: {
                    timezone: 'America/New_York',
                    effectiveFrom: '2026-12-05T00:00:00Z',
                },
            },
        ]) {
            assert.deepEqual(reply(body), body)
        }
    })

    it('reads, sets and clears the Home location within range', () => {
        assert.deepEqual(request({ type: 'getHomeLocation' }), {
            type: 'getHomeLocation',
        })
        assert.deepEqual(request({ type: 'clearHomeLocation' }), {
            type: 'clearHomeLocation',
        })
        assert.deepEqual(
            request({
                type: 'setHomeLocation',
                latitude: 51.51,
                longitude: -0.13,
            }),
            { type: 'setHomeLocation', latitude: 51.51, longitude: -0.13 }
        )
        for (const [latitude, longitude] of [
            [90.01, 0],
            [-90.01, 0],
            [0, 180.01],
            [0, -180.01],
        ]) {
            refusesRequest({ type: 'setHomeLocation', latitude, longitude })
        }
        for (const body of [
            { type: 'homeLocation', location: null },
            {
                type: 'homeLocation',
                location: { latitude: 51.51, longitude: -0.13 },
            },
        ]) {
            assert.deepEqual(reply(body), body)
        }
    })
})

describe('Rounding a Home location to about 1 km (NEM-410)', () => {
    it('keeps two decimal places, half away from zero', () => {
        assert.equal(roundCoordinate(51.50735), 51.51)
        assert.equal(roundCoordinate(-0.12776), -0.13)
        assert.equal(roundCoordinate(-0.125), -0.13)
        assert.equal(roundCoordinate(0.125), 0.13)
        assert.equal(roundCoordinate(-33.8688), -33.87)
    })
})

describe('Automation pushes (NEM-410)', () => {
    const pushes = [
        {
            type: 'automationChanged',
            automationId: AUTOMATION,
            change: 'created',
        },
        {
            type: 'automationChanged',
            automationId: AUTOMATION,
            change: 'deleted',
        },
        { type: 'automationRunFinished', automationId: AUTOMATION, runId: RUN },
        { type: 'automationAttentionChanged' },
        { type: 'homeTimezoneChanged' },
        { type: 'homeLocationChanged' },
        { type: 'homeEventsMissed' },
    ]

    it('arrive on a capability watch and reach clients as events', () => {
        for (const push of pushes) {
            assert.deepEqual(capabilityWatchPushSchema.parse(push), push)
            assert.deepEqual(deviceEventSchema.parse(push), push)
        }
        assert.equal(
            capabilityWatchPushSchema.safeParse({
                type: 'automationChanged',
                automationId: AUTOMATION,
                change: 'renamed',
            }).success,
            false
        )
    })
})

describe('Device state fields (NEM-416)', () => {
    it('reads what each Device reports and accepts', () => {
        assert.deepEqual(request({ type: 'listDeviceStateFields' }), {
            type: 'listDeviceStateFields',
        })
        const listed = {
            type: 'deviceStateFields',
            devices: [
                {
                    deviceId: LAMP,
                    fields: [
                        {
                            name: 'state',
                            observable: true,
                            settable: true,
                            value: { kind: 'enum', values: ['ON', 'OFF'] },
                        },
                        {
                            name: 'brightness',
                            observable: true,
                            settable: true,
                            value: {
                                kind: 'numeric',
                                range: { min: 0, max: 254 },
                            },
                        },
                        {
                            name: 'power',
                            observable: true,
                            settable: false,
                            value: { kind: 'numeric', unit: 'W' },
                        },
                    ],
                },
                {
                    deviceId: DOOR,
                    fields: [
                        {
                            name: 'contact',
                            observable: true,
                            settable: false,
                            value: { kind: 'boolean' },
                        },
                    ],
                },
            ],
        }
        assert.deepEqual(reply(listed), listed)
        assert.equal(
            controllerReplySchema.safeParse({
                type: 'deviceStateFields',
                devices: [
                    {
                        deviceId: LAMP,
                        fields: [
                            {
                                name: 'state',
                                observable: true,
                                settable: true,
                                value: { kind: 'toggle' },
                            },
                        ],
                    },
                ],
            }).success,
            false
        )
    })

    it('is a read, so it works while the Relay reconnects', () => {
        assert.ok(
            (AUTOMATION_READ_REQUESTS as readonly string[]).includes(
                'listDeviceStateFields'
            )
        )
    })
})
