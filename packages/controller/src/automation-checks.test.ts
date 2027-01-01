import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    ApiError,
    AUTOMATION_ERROR_CODES,
    type AutomationInput,
    type StateField,
} from '@nemu/protocol'
import {
    type AutomationContext,
    automationProblems,
    refusalText,
} from './automation-checks.ts'

const LAMP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a01'
const SENSOR = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a02'
const STRIP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a03'

const onOff: StateField = {
    name: 'state',
    observable: true,
    settable: true,
    value: { kind: 'enum', values: ['ON', 'OFF'] },
}

const context: AutomationContext = {
    timezone: 'Europe/London',
    hasLocation: true,
    fields: new Map<string, StateField[]>([
        [
            LAMP,
            [
                onOff,
                {
                    name: 'color_temp',
                    observable: true,
                    settable: true,
                    value: { kind: 'numeric', range: { min: 150, max: 500 } },
                },
            ],
        ],
        [
            SENSOR,
            [
                {
                    name: 'contact',
                    observable: true,
                    settable: false,
                    value: { kind: 'boolean' },
                },
                {
                    name: 'temperature',
                    observable: true,
                    settable: false,
                    value: { kind: 'numeric', unit: '°C' },
                },
            ],
        ],
        [
            STRIP,
            [
                { ...onOff, name: 'outlet_1' },
                { ...onOff, name: 'outlet_2' },
            ],
        ],
    ]),
    hasDevice: () => true,
    deviceName: (id) =>
        ({ [LAMP]: 'Reading Lamp', [SENSOR]: 'Hall Sensor', [STRIP]: 'Strip' })[
            id
        ] ?? 'A Device',
}

const valid: AutomationInput = {
    name: 'Evening',
    enabled: true,
    triggers: [{ kind: 'sun', event: 'sunset', offsetMinutes: -15 }],
    conditions: [
        {
            kind: 'state',
            deviceId: SENSOR,
            field: 'temperature',
            match: { kind: 'below', threshold: 18 },
        },
    ],
    actions: [{ deviceId: LAMP, payload: { state: 'ON', color_temp: 300 } }],
}

describe('automationProblems', () => {
    it('finds nothing wrong with an Automation the Controller takes', () => {
        assert.deepEqual(automationProblems(valid, context), [])
    })

    it('names fields in words when a value is wrong', () => {
        assert.deepEqual(
            automationProblems(
                {
                    ...valid,
                    actions: [
                        { deviceId: LAMP, payload: { color_temp: 600 } },
                        { deviceId: LAMP, payload: { state: 'DIM' } },
                        { deviceId: LAMP, payload: { color_temp: Number.NaN } },
                    ],
                },
                context
            ),
            [
                'Action 1: Color temperature must be from 150 to 500.',
                'Action 2: choose a value for On/off.',
                'Action 3: enter a number for Color temperature.',
            ]
        )
    })

    it('lets a State trigger watch any number, but only numbers go above', () => {
        const watch = (match: AutomationInput['triggers'][number]) =>
            automationProblems({ ...valid, triggers: [match] }, context)
        assert.deepEqual(
            watch({
                kind: 'state',
                deviceId: LAMP,
                field: 'color_temp',
                match: { kind: 'equals', value: 900 },
                holdMinutes: null,
            }),
            []
        )
        assert.deepEqual(
            watch({
                kind: 'state',
                deviceId: SENSOR,
                field: 'contact',
                match: { kind: 'above', threshold: 1 },
                holdMinutes: 2000,
            }),
            [
                'Trigger 1: Contact is not a number.',
                'Trigger 1: the hold is whole minutes from 1 to 1440.',
            ]
        )
    })

    it('sets a strip outlet on its own', () => {
        assert.deepEqual(
            automationProblems(
                {
                    ...valid,
                    actions: [
                        {
                            deviceId: STRIP,
                            payload: { outlet_1: 'ON', outlet_2: 'ON' },
                        },
                    ],
                },
                context
            ),
            [
                'Action 1: an action that sets an outlet sets only that outlet. Add another action for the rest.',
            ]
        )
    })

    it('says a Device that accepts no Commands cannot be set', () => {
        assert.deepEqual(
            automationProblems(
                {
                    ...valid,
                    actions: [{ deviceId: SENSOR, payload: { contact: true } }],
                },
                context
            ),
            ['Action 1: Hall Sensor can’t be set.']
        )
    })

    it('asks for the Home timezone and location the clock parts need', () => {
        assert.deepEqual(
            automationProblems(
                { ...valid, name: ' ', conditions: [], actions: [] },
                { ...context, timezone: null, hasLocation: false }
            ),
            [
                'Give it a name.',
                'Add at least one action.',
                'Set the Home timezone before saving a time, one-off or sun trigger, or a time window or weekday condition.',
                'Set the Home location in Home settings to use sunrise and sunset.',
            ]
        )
    })

    it('checks times, dates, days and offsets', () => {
        assert.deepEqual(
            automationProblems(
                {
                    ...valid,
                    triggers: [
                        { kind: 'time', time: '', weekdays: [] },
                        { kind: 'oneOff', date: '', time: '07:00' },
                        { kind: 'sun', event: 'sunrise', offsetMinutes: 200 },
                    ],
                    conditions: [
                        {
                            kind: 'timeWindow',
                            start: { kind: 'time', time: '06:00' },
                            end: { kind: 'time', time: '06:00' },
                        },
                    ],
                },
                context
            ),
            [
                'Trigger 1: enter a time.',
                'Trigger 1: choose at least one weekday.',
                'Trigger 2: enter a date.',
                'Trigger 3: the offset is whole minutes from -180 to 180.',
                'Condition 1: a time window needs two different times.',
            ]
        )
    })
})

describe('refusalText', () => {
    it('explains a refusal with the Device and field in words', () => {
        const refusal = new ApiError(
            AUTOMATION_ERROR_CODES.valueNotAllowed,
            'Reading Lamp does not accept that color_temp',
            400,
            { deviceId: LAMP, field: 'color_temp' }
        )
        assert.equal(
            refusalText(refusal, context),
            'Reading Lamp doesn’t accept that value for color temperature.'
        )
    })

    it('says a one-off whose time has passed needs a later time', () => {
        const refusal = new ApiError(
            AUTOMATION_ERROR_CODES.oneOffPassed,
            "This one-off's time has passed",
            400
        )
        assert.equal(
            refusalText(refusal, context),
            'Its one-off time has passed. Pick a later time to turn it on.'
        )
    })
})
