import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    actionText,
    conditionText,
    fieldLabel,
    startedByText,
    triggersSummary,
    triggerText,
} from './automation-text.ts'

describe('fieldLabel', () => {
    it('names the fields Devices commonly report in words', () => {
        assert.equal(fieldLabel('state'), 'On/off')
        assert.equal(fieldLabel('color_temp'), 'Colour temperature')
        assert.equal(fieldLabel('brightness'), 'Brightness')
        assert.equal(fieldLabel('contact'), 'Contact')
    })

    it('names a strip outlet by its number', () => {
        assert.equal(fieldLabel('outlet_2'), 'Outlet 2')
        assert.equal(fieldLabel('outlet_usb'), 'Outlet usb')
    })

    it('turns any other field into words', () => {
        assert.equal(fieldLabel('child_lock'), 'Child lock')
        assert.equal(fieldLabel('CO2'), 'CO2')
    })
})

const LAMP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a01'
const names = (deviceId: string) =>
    deviceId === LAMP ? 'Reading Lamp' : 'Someone else'

describe('Automation summaries', () => {
    it('reads each kind of trigger in words, in the Home timezone', () => {
        assert.equal(
            triggerText({
                kind: 'time',
                time: '07:00',
                weekdays: ['mon', 'tue'],
            }),
            'At 07:00 on Mon, Tue'
        )
        assert.equal(
            triggerText({
                kind: 'time',
                time: '07:00',
                weekdays: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
            }),
            'At 07:00 every day'
        )
        assert.equal(
            triggerText({ kind: 'oneOff', date: '2026-12-24', time: '06:30' }),
            'Once on 2026-12-24 at 06:30'
        )
        assert.equal(
            triggerText({ kind: 'sun', event: 'sunset', offsetMinutes: 0 }),
            'At sunset'
        )
        assert.equal(
            triggerText({ kind: 'sun', event: 'sunset', offsetMinutes: -30 }),
            '30 minutes before sunset'
        )
    })

    it('names the Device and its field in words', () => {
        const watch = {
            kind: 'state',
            deviceId: LAMP,
            field: 'state',
            match: { kind: 'equals', value: 'ON' },
            holdMinutes: null,
        } as const
        assert.equal(
            triggerText(watch, names),
            'When Reading Lamp on/off is ON'
        )
        assert.equal(
            triggerText({ ...watch, deviceName: 'Old Lamp' }, names),
            'When Old Lamp on/off is ON'
        )
        assert.equal(
            triggerText(
                {
                    ...watch,
                    field: 'temperature',
                    match: { kind: 'above', threshold: 25 },
                },
                names
            ),
            'When Reading Lamp temperature goes above 25'
        )
        assert.equal(
            triggerText(
                {
                    ...watch,
                    field: 'contact',
                    match: { kind: 'equals', value: false },
                    holdMinutes: 5,
                },
                names
            ),
            'When Reading Lamp contact is false for 5 minutes'
        )
        assert.equal(
            conditionText(
                {
                    kind: 'state',
                    deviceId: LAMP,
                    field: 'color_temp',
                    match: { kind: 'below', threshold: 300 },
                },
                names
            ),
            'Reading Lamp colour temperature is below 300'
        )
        assert.equal(
            actionText(
                { deviceId: LAMP, payload: { state: 'ON', brightness: 200 } },
                names
            ),
            'Set Reading Lamp on/off to ON, brightness to 200'
        )
        assert.equal(
            actionText({ deviceId: LAMP, payload: { outlet_2: 'OFF' } }, names),
            'Set Reading Lamp outlet 2 to OFF'
        )
    })

    it('reads conditions on the clock', () => {
        assert.equal(
            conditionText({
                kind: 'timeWindow',
                start: { kind: 'time', time: '22:00' },
                end: { kind: 'sun', event: 'sunrise', offsetMinutes: 0 },
            }),
            'Between 22:00 and sunrise'
        )
        assert.equal(
            conditionText({ kind: 'weekdays', weekdays: ['sat', 'sun'] }),
            'On Sat, Sun'
        )
    })

    it('counts the triggers after the first', () => {
        const first = {
            kind: 'sun',
            event: 'sunrise',
            offsetMinutes: 0,
        } as const
        assert.equal(triggersSummary(first, 1), 'At sunrise')
        assert.equal(
            triggersSummary(first, 2),
            'At sunrise, and 1 more trigger'
        )
        assert.equal(
            triggersSummary(first, 3),
            'At sunrise, and 2 more triggers'
        )
    })

    it('says which trigger started a run while it still exists', () => {
        const startedBy = {
            kind: 'trigger',
            triggerId: 'b',
            triggerKind: 'time',
        } as const
        assert.equal(
            startedByText(startedBy, [{ id: 'a' }, { id: 'b' }]),
            'Started by trigger 2 (time)'
        )
        assert.equal(startedByText(startedBy), 'Started by a time trigger')
        assert.equal(
            startedByText({ kind: 'runNow', membershipId: 'm1', by: null }),
            'Run now by Someone no longer in this Home'
        )
    })
})
