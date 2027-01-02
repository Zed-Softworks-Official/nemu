import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
    CapabilityCurrentState,
    Device,
    DeviceState,
} from '@nemu/protocol'
import { deviceStatus, isAnyOn, isLit } from './device-summary.ts'

function device(state?: DeviceState, extra: Partial<Device> = {}): Device {
    return {
        id: 'd',
        name: 'Thing',
        type: 'other',
        protocol: 'matter',
        externalId: '7',
        online: true,
        state,
        ...extra,
    }
}

const STRIP = device({
    outlets: [
        { id: '1', state: 'ON' },
        { id: '2', state: 'ON' },
        { id: '3', state: 'OFF' },
    ],
})

function power(
    available: boolean,
    physicalScope = { kind: 'device' } as object
): CapabilityCurrentState {
    return {
        capabilityId: 'power',
        device: { protocol: 'matter', externalId: '7' },
        physicalScope,
        kind: 'power',
        value: { value: 40, scale: 0 },
        availability: available
            ? { status: 'available' }
            : { status: 'unavailable', reason: 'freshnessExpired' },
        revision: 1,
    } as CapabilityCurrentState
}

describe('the status line', () => {
    const cases: [
        name: string,
        state: DeviceState | undefined,
        line: string,
    ][] = [
        [
            'a white light',
            { state: 'ON', brightness: 127, color_temp: 370 },
            'On · 50% · 2703 K',
        ],
        [
            'a light that is off',
            { state: 'OFF', brightness: 0, color_temp: 370 },
            'Off',
        ],
        [
            'a light showing a color',
            {
                state: 'ON',
                color_mode: 'xy',
                color_temp: 370,
                color: { hex: '#FF0000' },
            },
            'On · #FF0000',
        ],
        [
            'a light showing white',
            {
                state: 'ON',
                color_mode: 'color_temp',
                color_temp: 370,
                color: { hex: '#FF0000' },
            },
            'On · 2703 K',
        ],
        ['a light without power', { brightness: 127 }, '50%'],
        ['a plug', { state: 'ON', temperature: 31 }, 'On'],
        [
            'a switch with two endpoints',
            { state_left: 'ON', state_right: 'OFF' },
            '1 of 2 on',
        ],
        [
            'a climate sensor',
            { temperature: 21.44, humidity: 46 },
            '21.4° · 46% humidity',
        ],
        ['a thermostat', { local_temperature: 20 }, '20°'],
        ['a closed contact', { contact: true, temperature: 21 }, 'Closed'],
        ['an open contact', { contact: false, vibration: true }, 'Open'],
        ['motion', { occupancy: true, temperature: 21 }, 'Detected'],
        ['one of two alarms', { smoke: false, gas: true }, 'Detected'],
        ['no alarm', { smoke: false, gas: false }, 'Clear'],
        ['a lock', { state: 'LOCK' }, 'Online'],
        ['a silent Device', undefined, 'Online'],
    ]
    for (const [name, state, line] of cases) {
        it(`is right for ${name}`, () =>
            assert.equal(deviceStatus(device(state)), line))
    }

    it('adds the power of a strip only while it is known', () => {
        const line = (capability: CapabilityCurrentState) =>
            deviceStatus(STRIP, { capabilities: [capability] })
        assert.equal(line(power(true)), '2 of 3 on · 40 W')
        assert.equal(line(power(false)), '2 of 3 on')
        assert.equal(
            line(power(true, { kind: 'component', componentId: '1' })),
            '2 of 3 on'
        )
    })

    it('says only Offline while offline, and marks what is last known', () => {
        const lamp = device({ state: 'ON', brightness: 127 })
        const offline = { ...lamp, online: false }
        assert.equal(deviceStatus(offline), 'Offline')
        assert.equal(
            deviceStatus(lamp, { lastKnown: true }),
            'Last known · On · 50%'
        )
        assert.equal(
            deviceStatus(offline, { lastKnown: true }),
            'Last known · Offline'
        )
    })
})

it('lights only a reachable Device whose own power is on', () => {
    const lamp = device({ state: 'ON', brightness: 10 })
    assert.equal(isLit(lamp, false), true)
    assert.equal(isLit(lamp, true), false)
    assert.equal(isLit({ ...lamp, online: false }, false), false)
    assert.equal(isLit(STRIP, false), false)
})

it('counts a strip with an outlet on', () => {
    assert.equal(isAnyOn(STRIP), true)
    assert.equal(isAnyOn(device({ state: 'OFF' })), false)
    assert.equal(isAnyOn(device({ contact: true })), false)
})
