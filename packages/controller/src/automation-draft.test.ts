import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Automation, StateField } from '@nemu/protocol'
import type { AutomationContext } from './automation-checks.ts'
import {
    conditionKinds,
    deviceLookup,
    deviceOptions,
    draftFrom,
    mergeRuns,
    newAction,
    newCondition,
    newTrigger,
    triggerKinds,
    withActionField,
} from './automation-draft.ts'

const SENSOR = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a01'
const LAMP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a02'

const onOff: StateField = {
    name: 'state',
    observable: true,
    settable: true,
    value: { kind: 'enum', values: ['ON', 'OFF'] },
}

function home(overrides: Partial<AutomationContext> = {}): AutomationContext {
    return {
        timezone: 'Europe/London',
        hasLocation: false,
        fields: new Map<string, StateField[]>([
            [
                SENSOR,
                [
                    {
                        name: 'contact',
                        observable: true,
                        settable: false,
                        value: { kind: 'boolean' },
                    },
                ],
            ],
            [
                LAMP,
                [
                    onOff,
                    {
                        name: 'brightness',
                        observable: true,
                        settable: true,
                        value: {
                            kind: 'numeric',
                            range: { min: 1, max: 254 },
                        },
                    },
                ],
            ],
        ]),
        deviceName: () => 'A Device',
        hasDevice: () => true,
        ...overrides,
    }
}

describe('The kinds an Automation can use', () => {
    it('offers times once the Home timezone is set, and sun once its location is', () => {
        assert.deepEqual(triggerKinds(home({ timezone: null })), ['state'])
        assert.deepEqual(triggerKinds(home()), ['time', 'oneOff', 'state'])
        assert.deepEqual(triggerKinds(home({ hasLocation: true })), [
            'time',
            'oneOff',
            'sun',
            'state',
        ])
        assert.deepEqual(conditionKinds(home({ timezone: null })), ['state'])
        assert.deepEqual(conditionKinds(home()), [
            'timeWindow',
            'weekdays',
            'state',
        ])
    })
})

describe('A new part', () => {
    it('watches the first Device that reports anything, from its first value', () => {
        assert.deepEqual(newTrigger('state', home()), {
            kind: 'state',
            deviceId: SENSOR,
            field: 'contact',
            match: { kind: 'equals', value: true },
            holdMinutes: null,
        })
        assert.deepEqual(newCondition('state', home(), LAMP), {
            kind: 'state',
            deviceId: LAMP,
            field: 'state',
            match: { kind: 'equals', value: 'ON' },
        })
    })

    it('starts a one-off on tomorrow in the Home timezone, so its time has not passed', () => {
        const trigger = newTrigger(
            'oneOff',
            home({ timezone: 'Pacific/Kiritimati' })
        )
        assert.equal(trigger.kind, 'oneOff')
        const today = new Date(
            `${new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Pacific/Kiritimati',
            }).format(new Date())}T00:00:00Z`
        )
        today.setUTCDate(today.getUTCDate() + 1)
        assert.equal(
            trigger.kind === 'oneOff' && trigger.date,
            today.toISOString().slice(0, 10)
        )
    })

    it('sets the first field of the first Device that accepts Commands', () => {
        assert.deepEqual(newAction(home()), {
            deviceId: LAMP,
            payload: { state: 'ON' },
        })
        assert.deepEqual(newAction(home(), SENSOR), {
            deviceId: SENSOR,
            payload: {},
        })
    })
})

describe('The Devices a picker offers', () => {
    const outlet: StateField = { ...onOff, observable: false }
    const button: StateField = { ...onOff, settable: false }
    const named = {
        fields: new Map<string, StateField[]>([
            ['a', [onOff]],
            ['b', [onOff]],
            ['plug', [outlet]],
            ['button', [button]],
            ['blank', []],
        ]),
        ...deviceLookup(
            [
                { id: 'a', name: 'Lamp' },
                { id: 'b', name: 'Fan' },
                { id: 'plug', name: 'Plug' },
                { id: 'button', name: 'Button' },
                { id: 'blank', name: 'Hub' },
                { id: 'quiet', name: 'Bridge' },
            ],
            undefined
        ),
    }

    it('offers the Devices that fit the use, sorted by name', () => {
        const labels = (use: 'watch' | 'set', selected: string) =>
            deviceOptions(use, selected, named).map(({ label }) => label)
        assert.deepEqual(labels('watch', 'a'), ['Button', 'Fan', 'Lamp'])
        assert.deepEqual(labels('set', ''), ['Fan', 'Lamp', 'Plug'])
    })

    it('calls a selected Device removed only when the Home no longer has it', () => {
        const last = (use: 'watch' | 'set', selected: string) =>
            deviceOptions(use, selected, named).at(-1)
        assert.deepEqual(last('set', 'gone'), {
            value: 'gone',
            label: 'A Device (removed)',
            disabled: true,
        })
        assert.deepEqual(last('set', 'button'), {
            value: 'button',
            label: 'Button (nothing to set)',
            disabled: true,
        })
        assert.equal(last('watch', 'plug')?.label, 'Plug (nothing to watch)')
        assert.equal(last('watch', 'blank')?.label, 'Hub (nothing to watch)')
        assert.equal(last('set', 'quiet')?.label, 'Bridge (nothing to set)')
    })

    it('calls nothing removed before the Devices are known', () => {
        assert.equal(deviceLookup(undefined, undefined).hasDevice('a'), true)
    })
})

describe('withActionField', () => {
    it('sets an outlet alone, and clears outlets when setting anything else', () => {
        assert.deepEqual(
            withActionField({ state: 'ON', brightness: 3 }, 'outlet_1', 'OFF'),
            { outlet_1: 'OFF' }
        )
        assert.deepEqual(withActionField({ outlet_1: 'OFF' }, 'state', 'ON'), {
            state: 'ON',
        })
        assert.deepEqual(
            withActionField(
                { state: 'ON', brightness: 3 },
                'brightness',
                undefined
            ),
            { state: 'ON' }
        )
    })
})

describe('draftFrom', () => {
    it('starts a new Automation with the first kind the Home allows', () => {
        assert.deepEqual(draftFrom(undefined, home({ timezone: null })), {
            name: '',
            enabled: true,
            triggers: [newTrigger('state', home())],
            conditions: [],
            actions: [newAction(home())],
        })
    })

    it('keeps an Automation’s trigger ids and leaves out the names the Controller adds', () => {
        const automation: Automation = {
            id: '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a99',
            name: 'Door',
            enabled: false,
            needsAttention: null,
            createdBy: null,
            lastEditedBy: null,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            triggers: [
                {
                    id: 't1',
                    kind: 'state',
                    deviceId: SENSOR,
                    deviceName: 'Front Door',
                    field: 'contact',
                    match: { kind: 'equals', value: false },
                    holdMinutes: 5,
                },
            ],
            conditions: [
                {
                    kind: 'state',
                    deviceId: LAMP,
                    deviceName: 'Porch',
                    field: 'state',
                    match: { kind: 'equals', value: 'OFF' },
                },
            ],
            actions: [
                {
                    deviceId: LAMP,
                    deviceName: 'Porch',
                    payload: { state: 'ON' },
                },
            ],
        } as Automation
        assert.deepEqual(draftFrom(automation, home()), {
            name: 'Door',
            enabled: false,
            triggers: [
                {
                    id: 't1',
                    kind: 'state',
                    deviceId: SENSOR,
                    field: 'contact',
                    match: { kind: 'equals', value: false },
                    holdMinutes: 5,
                },
            ],
            conditions: [
                {
                    kind: 'state',
                    deviceId: LAMP,
                    field: 'state',
                    match: { kind: 'equals', value: 'OFF' },
                },
            ],
            actions: [{ deviceId: LAMP, payload: { state: 'ON' } }],
        })
    })
})

describe('mergeRuns', () => {
    it('keeps newer runs first, each once, the fresher copy winning', () => {
        assert.deepEqual(
            mergeRuns(
                [
                    { id: 'c', at: 3 },
                    { id: 'b', at: 'fresh' },
                ],
                [
                    { id: 'b', at: 'stale' },
                    { id: 'a', at: 1 },
                ]
            ),
            [
                { id: 'c', at: 3 },
                { id: 'b', at: 'fresh' },
                { id: 'a', at: 1 },
            ]
        )
    })
})
