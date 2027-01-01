import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Device, DeviceState } from '@nemu/protocol'
import {
    commandRequest,
    controlsForDevice,
    type DeviceChange,
    powerControl,
} from './device-controls.ts'

function light(state: DeviceState, extra: Partial<Device> = {}): Device {
    return {
        id: 'lamp',
        name: 'Lamp',
        type: 'light',
        online: true,
        state,
        ...extra,
    }
}

function change(
    device: Device,
    key: string,
    desired: boolean | number | string
): DeviceChange {
    const control = controlsForDevice(device).find((c) => c.key === key)
    assert.ok(control, `${key} is not a control`)
    return (control.change as (value: typeof desired) => DeviceChange)(desired)
}

const toggles = (device: Device) =>
    controlsForDevice(device).flatMap((control) =>
        control.kind === 'toggle' ? [[control.label, control.on]] : []
    )

describe('toggles', () => {
    it('appear only for a Device that reports on or off', () => {
        const power = (state: DeviceState) => powerControl(light(state))?.on
        assert.equal(power({ state: 'OFF' }), false)
        assert.equal(power({ on: true }), true)
        assert.equal(power({}), undefined)
        assert.equal(power({ state: 'OPEN' }), undefined)
        assert.equal(power({ state: 'LOCK' }), undefined)
    })

    it('are one per outlet of a strip, whose own state is left out', () => {
        const strip = light({
            state: 'ON',
            outlets: [
                { id: 1, name: 'Kettle', state: 'ON' },
                { id: '2', state: 'off' },
                { id: '3', name: 'Silent' },
            ],
        })
        assert.deepEqual(toggles(strip), [
            ['Kettle', true],
            ['Outlet 2', false],
        ])
        assert.deepEqual(change(strip, 'outlet:1', false).payload, {
            outlet: '1',
            state: 'OFF',
        })
    })

    it('are one per endpoint of a switch with several', () => {
        const device = light({ state_left: 'ON', state_l1: 'OFF' })
        assert.deepEqual(toggles(device), [
            ['Left', true],
            ['L1', false],
        ])
        assert.deepEqual(change(device, 'state_left', false).payload, {
            state_left: 'OFF',
        })
    })
})

describe('levels', () => {
    const LAMP = light({ state: 'ON', brightness: 101, color_temp: 300 })
    const LIMITED = light(LAMP.state ?? {}, {
        limits: {
            brightness: { min: 1, max: 201 },
            colorTemp: { min: 200, max: 400 },
        },
    })
    const levels = (device: Device) =>
        controlsForDevice(device).flatMap((control) =>
            control.kind === 'level' ? [control.format(control.value)] : []
        )

    it('stay inside the Device’s own limits', () => {
        assert.deepEqual(levels(LIMITED), ['50%', '3333 K'])
        assert.deepEqual(change(LIMITED, 'brightness', 100).payload, {
            brightness: 201,
        })
        assert.deepEqual(change(LIMITED, 'colorTemp', 2000).payload, {
            color_temp: 400,
        })
        assert.deepEqual(change(LIMITED, 'colorTemp', 6500).payload, {
            color_temp: 200,
        })
    })

    it('use the common ranges when the Device reports no limits', () => {
        assert.deepEqual(levels(LAMP), ['40%', '3333 K'])
        assert.deepEqual(change(LAMP, 'brightness', 100).payload, {
            brightness: 254,
        })
        assert.deepEqual(change(LAMP, 'colorTemp', 1111).payload, {
            color_temp: 500,
        })
    })

    it('leave out a color temperature that means nothing', () => {
        assert.deepEqual(levels(light({ color_temp: 0 })), [])
    })
})

describe('color', () => {
    const hexOf = (state: DeviceState) =>
        controlsForDevice(light(state)).flatMap((control) =>
            control.kind === 'color' ? [control.hex] : []
        )

    it('is read in every form a Device reports it', () => {
        assert.deepEqual(hexOf({ color: { hex: '#ff0000' } }), ['#FF0000'])
        assert.deepEqual(hexOf({ color: '00ff00' }), ['#00FF00'])
        assert.deepEqual(hexOf({ color: { r: 0, g: 0, b: 255 } }), ['#0000FF'])
        assert.deepEqual(hexOf({ color: { hue: 120, saturation: 100 } }), [
            '#00FF00',
        ])
        assert.deepEqual(hexOf({ hue: 240, saturation: 0 }), ['#FFFFFF'])
        assert.deepEqual(hexOf({ color: { x: 0.7, y: 0.3 } }).length, 1)
    })

    it('is a control without a value when its form is unknown', () => {
        assert.deepEqual(hexOf({ color: {} }), [undefined])
        assert.deepEqual(hexOf({ state: 'ON' }), [])
    })

    it('is sent as hex', () => {
        const device = light({ color: {} })
        assert.deepEqual(change(device, 'color', '00ff00').payload, {
            color: { hex: '#00FF00' },
        })
        assert.throws(() => change(device, 'color', 'green'))
    })

    it('shares one Command with the color temperature', () => {
        const device = light({ color: {}, color_temp: 300 })
        assert.equal(change(device, 'color', '#00FF00').command, 'color')
        assert.equal(change(device, 'colorTemp', 3000).command, 'color')
    })
})

describe('a report that confirms a Command', () => {
    const before = light({
        state: 'ON',
        brightness: 20,
        color_temp: 200,
        color: { hex: '#FF0000' },
    })
    const cases: [
        name: string,
        key: string,
        desired: boolean | number | string,
        reported: DeviceState,
        confirms: boolean,
    ][] = [
        ['power', 'power', false, { state: 'OFF' }, true],
        ['other power', 'power', false, { state: 'ON' }, false],
        ['no power', 'power', false, {}, false],
        ['brightness', 'brightness', 50, { brightness: 128 }, true],
        ['other brightness', 'brightness', 50, { brightness: 90 }, false],
        [
            'off at the minimum',
            'brightness',
            0,
            { state: 'OFF', brightness: 20 },
            true,
        ],
        ['off with no level', 'brightness', 0, { state: 'OFF' }, true],
        ['color temperature', 'colorTemp', 3333, { color_temp: 301 }, true],
        [
            'other color temperature',
            'colorTemp',
            3333,
            { color_temp: 250 },
            false,
        ],
        ['a color', 'color', '#00FF00', { color: { hex: '#00ff00' } }, true],
        [
            'a changed color',
            'color',
            '#00FF00',
            { color: { x: 0.3, y: 0.6 } },
            true,
        ],
        [
            'the same color',
            'color',
            '#00FF00',
            { color: { hex: '#FF0000' }, battery: 4 },
            false,
        ],
    ]
    for (const [name, key, desired, reported, confirms] of cases) {
        it(name, () => {
            const request = commandRequest(before, change(before, key, desired))
            assert.equal(request.reportedBy(light(reported)), confirms)
        })
    }

    it('is for the outlet that was asked', () => {
        const strip = (one: string, two: string) =>
            light({
                outlets: [
                    { id: '1', state: one },
                    { id: '2', state: two },
                ],
            })
        const off = strip('OFF', 'OFF')
        const request = commandRequest(off, change(off, 'outlet:1', true))
        assert.equal(request.reportedBy(strip('OFF', 'ON')), false)
        assert.equal(request.reportedBy(strip('ON', 'OFF')), true)
    })
})

it('turning a light off supersedes its brightness Command', () => {
    const lamp = light({ state: 'ON', brightness: 20 })
    const supersedes = (key: string, desired: boolean | number) =>
        commandRequest(lamp, change(lamp, key, desired)).supersedes
    assert.deepEqual(supersedes('power', false), ['brightness'])
    assert.deepEqual(supersedes('power', true), [])
    assert.deepEqual(supersedes('brightness', 0), [])
})
