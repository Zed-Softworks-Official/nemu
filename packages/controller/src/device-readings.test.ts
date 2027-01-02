import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
    CapabilityCurrentState,
    Device,
    DeviceState,
} from '@nemu/protocol'
import {
    capabilitiesForDevice,
    deviceBattery,
    deviceDetails,
    noReadingsText,
    readingText,
    stateReadingsForDevice,
} from './device-readings.ts'

function device(state?: DeviceState, extra: Partial<Device> = {}): Device {
    return {
        id: 'd',
        name: 'Thing',
        type: 'sensor',
        protocol: 'zigbee',
        externalId: '0x1',
        online: true,
        state,
        ...extra,
    }
}

function capability(
    overrides: Partial<CapabilityCurrentState>
): CapabilityCurrentState {
    return {
        capabilityId: 'power',
        device: { protocol: 'zigbee', externalId: '0x1' },
        physicalScope: { kind: 'device' },
        kind: 'power',
        value: { value: 125, scale: 1 },
        availability: { status: 'available' },
        revision: 1,
        ...overrides,
    } as CapabilityCurrentState
}

const rows = (state: DeviceState) =>
    stateReadingsForDevice(device(state)).map(({ label, reading }) => [
        label,
        reading,
    ])

describe('state readings', () => {
    it('use labels, units and words, always in the same order', () => {
        assert.deepEqual(
            rows({
                battery: 91,
                contact: false,
                humidity: 46.123,
                temperature: 21.4,
                lock_state: 'not_fully_locked',
            }),
            [
                ['Temperature', '21.4 °C'],
                ['Humidity', '46.12%'],
                ['Contact', 'Open'],
                ['Lock', 'Not fully locked'],
                ['Battery', '91%'],
            ]
        )
    })

    it('leave out what has a control and what has no words', () => {
        assert.deepEqual(
            rows({
                state: 'ON',
                brightness: 127,
                color_temp: 300,
                linkquality: 90,
                position: null,
            }),
            []
        )
        assert.deepEqual(rows({ state: 'OPEN' }), [['State', 'Open']])
    })
})

describe('Capability readings', () => {
    it('name the outlet they belong to', () => {
        const strip = device({ outlets: [{ id: '1', name: 'Kettle' }] })
        const component = (componentId: string) =>
            capability({
                capabilityId: componentId,
                physicalScope: { kind: 'component', componentId },
            } as Partial<CapabilityCurrentState>)
        assert.deepEqual(
            capabilitiesForDevice(strip, [
                capability({}),
                component('1'),
                component('9'),
            ]).map(({ label, reading }) => [label, reading]),
            [
                ['Power draw', '12.5 W'],
                ['Power draw (Kettle)', '12.5 W'],
                ['Power draw (9)', '12.5 W'],
            ]
        )
    })

    it('have no reading while unavailable, and skip other Devices', () => {
        const readings = capabilitiesForDevice(device(), [
            capability({
                availability: {
                    status: 'unavailable',
                    reason: 'freshnessExpired',
                    since: '2026-11-01T00:00:00Z',
                },
            } as Partial<CapabilityCurrentState>),
            capability({
                device: { protocol: 'zigbee', externalId: '0x2' },
            } as Partial<CapabilityCurrentState>),
        ])
        assert.deepEqual(
            readings.map((reading) => readingText(reading, true)),
            ['Unknown']
        )
    })
})

it('labels a reading that is last known, but not one that is unknown', () => {
    const text = (reading: string | null, current: boolean) =>
        readingText({ id: 'x', label: 'X', reading }, current)
    assert.equal(text('4 W', true), '4 W')
    assert.equal(text('4 W', false), '4 W (last known)')
    assert.equal(text(null, false), 'Unknown')
})

it('calls a battery low when it is empty or the Device says so', () => {
    const battery = (state: DeviceState) => deviceBattery(device(state))
    assert.equal(battery({}), null)
    assert.equal(battery({ battery_low: false }), null)
    assert.deepEqual(battery({ battery: 4 }), { low: false, text: '4%' })
    assert.deepEqual(battery({ battery: 0 }), {
        low: true,
        text: 'Low battery · 0%',
    })
    assert.deepEqual(battery({ battery: 9, battery_low: true }), {
        low: true,
        text: 'Low battery · 9%',
    })
    assert.deepEqual(battery({ battery_low: true }), {
        low: true,
        text: 'Low battery',
    })
})

it('says Unknown for a model and manufacturer that were not reported', () => {
    const details = (subject: Device) =>
        deviceDetails(subject).map(({ value }) => value)
    assert.deepEqual(details(device({}, { protocol: undefined })), [
        'Sensor',
        'Unknown',
        'Unknown',
        'Unknown',
    ])
    assert.deepEqual(
        details(device({ vendor: 'Aqara' }, { model: 'MCCGQ11LM' })),
        ['Sensor', 'Zigbee', 'MCCGQ11LM', 'Aqara']
    )
})

it('tells a silent Device from one with nothing to show', () => {
    assert.match(noReadingsText(device()), /hasn’t reported/)
    assert.match(noReadingsText(device({})), /hasn’t reported/)
    assert.match(noReadingsText(device({ linkquality: 9 })), /nothing this app/)
})
