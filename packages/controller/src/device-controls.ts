import {
    brightnessRange,
    brightnessToPercent,
    colorTempRange,
    type Device,
    type DeviceState,
    kelvinRange,
    kelvinToMireds,
    miredsToKelvin,
    percentToBrightness,
} from '@nemu/protocol'
import type { CommandRequest } from './command-tracker.ts'
import {
    colorReport,
    normalizeHex,
    reportedHex,
    reportsColor,
} from './device-color.ts'
import {
    deviceOutlets,
    finiteNumber,
    onOff,
    reportedPower,
    sentenceCase,
} from './device-state.ts'

const COLOR_TEMP_TOLERANCE_MIREDS = 1
const BRIGHTNESS_TOLERANCE_PERCENT = 1

export type DeviceChange = {
    control: string
    command: string
    value: boolean | number | string
    label: string
    payload: DeviceState
}

type Control<Value> = {
    key: string
    command: string
    label: string
    change: (desired: Value) => DeviceChange
}

export type ToggleControl = Control<boolean> & {
    kind: 'toggle'
    on: boolean
    outletId?: string
}

export type LevelControl = Control<number> & {
    kind: 'level'
    value: number
    min: number
    max: number
    track: 'plain' | 'warmToCool'
    snap: (value: number) => number
    format: (value: number) => string
}

export type ColorControl = Control<string> & {
    kind: 'color'
    hex: string | undefined
}

export type DeviceControl = ToggleControl | LevelControl | ColorControl

export function controlsForDevice(device: Device): DeviceControl[] {
    const state = device.state ?? {}
    return [
        ...togglesOf(device, state),
        ...brightnessOf(device, state),
        ...colorTempOf(device, state),
        ...colorOf(state),
    ]
}

export function powerControl(device: Device): ToggleControl | undefined {
    return togglesOf(device, device.state ?? {}).find(
        ({ key }) => key === 'power'
    )
}

function togglesOf(device: Device, state: DeviceState): ToggleControl[] {
    const outlets = deviceOutlets(device).flatMap(({ id, name, on }) =>
        on === undefined
            ? []
            : [
                  {
                      ...toggle(`outlet:${id}`, name, on, (desired) => ({
                          outlet: id,
                          state: desired,
                      })),
                      outletId: id,
                  },
              ]
    )
    if (outlets.length > 0) return outlets

    const endpoints = Object.entries(state).flatMap(([key, value]) => {
        const endpoint = /^state_(.+)$/.exec(key)?.[1]
        const on = typeof value === 'string' ? onOff(value) : undefined
        return endpoint === undefined || on === undefined
            ? []
            : [
                  toggle(key, sentenceCase(endpoint), on, (desired) => ({
                      [key]: desired,
                  })),
              ]
    })
    if (endpoints.length > 0) return endpoints

    const on = reportedPower(state)
    return on === undefined
        ? []
        : [toggle('power', 'Power', on, (desired) => ({ state: desired }))]
}

function toggle(
    key: string,
    label: string,
    on: boolean,
    payload: (desired: 'ON' | 'OFF') => DeviceState
): ToggleControl {
    return {
        kind: 'toggle',
        key,
        command: key,
        label,
        on,
        change: (desired) => ({
            control: key,
            command: key,
            value: desired,
            label: desired ? 'on' : 'off',
            payload: payload(desired ? 'ON' : 'OFF'),
        }),
    }
}

function brightnessOf(device: Device, state: DeviceState): LevelControl[] {
    const raw = finiteNumber(state.brightness) ?? finiteNumber(state.level)
    if (raw === undefined) return []
    const range = brightnessRange(device)
    const format = (percent: number) => `${percent}%`
    return [
        {
            kind: 'level',
            key: 'brightness',
            command: 'brightness',
            label: 'Brightness',
            value: brightnessToPercent(raw, range),
            min: 0,
            max: 100,
            track: 'plain',
            snap: Math.round,
            format,
            change: (desired) => ({
                control: 'brightness',
                command: 'brightness',
                value: desired,
                label: format(desired),
                payload: { brightness: percentToBrightness(desired, range) },
            }),
        },
    ]
}

function reportedMireds(state: DeviceState): number | undefined {
    const mireds =
        finiteNumber(state.color_temp) ?? finiteNumber(state.colorTemp)
    return mireds !== undefined && mireds > 0 ? mireds : undefined
}

function colorTempOf(device: Device, state: DeviceState): LevelControl[] {
    const mireds = reportedMireds(state)
    if (mireds === undefined) return []
    const range = colorTempRange(device)
    const format = (kelvin: number) => `${kelvin} K`
    return [
        {
            kind: 'level',
            key: 'colorTemp',
            command: 'color',
            label: 'Color temperature',
            value: miredsToKelvin(mireds),
            ...kelvinRange(range),
            track: 'warmToCool',
            snap: (kelvin) => miredsToKelvin(kelvinToMireds(kelvin, range)),
            format,
            change: (desired) => ({
                control: 'colorTemp',
                command: 'color',
                value: desired,
                label: format(desired),
                payload: { color_temp: kelvinToMireds(desired, range) },
            }),
        },
    ]
}

function colorOf(state: DeviceState): ColorControl[] {
    if (!reportsColor(state)) return []
    return [
        {
            kind: 'color',
            key: 'color',
            command: 'color',
            label: 'Color',
            hex: reportedHex(state),
            change: (desired) => {
                const hex = normalizeHex(desired)
                if (!hex) throw new Error('Invalid color')
                return {
                    control: 'color',
                    command: 'color',
                    value: hex,
                    label: hex,
                    payload: { color: { hex } },
                }
            },
        },
    ]
}

export function commandRequest(
    device: Device,
    change: DeviceChange
): CommandRequest<DeviceChange> {
    return {
        deviceId: device.id,
        control: change.command,
        desired: change,
        payload: change.payload,
        supersedes:
            change.control === 'power' && change.value === false
                ? ['brightness']
                : [],
        reportedBy: (reported) => reportsChange(change, reported, device),
    }
}

function reportsChange(
    change: DeviceChange,
    reported: Device,
    before: Device
): boolean {
    const state = reported.state ?? {}
    const control = controlsForDevice(reported).find(
        ({ key }) => key === change.control
    )
    switch (change.control) {
        case 'brightness':
            if (
                Number(change.payload.brightness) <=
                    brightnessRange(reported).min &&
                reportedPower(state) === false
            ) {
                return true
            }
            return (
                control?.kind === 'level' &&
                Math.abs(control.value - Number(change.value)) <=
                    BRIGHTNESS_TOLERANCE_PERCENT
            )
        case 'colorTemp': {
            const mireds = reportedMireds(state)
            return (
                mireds !== undefined &&
                Math.abs(mireds - Number(change.payload.color_temp)) <=
                    COLOR_TEMP_TOLERANCE_MIREDS
            )
        }
        case 'color':
            return (
                control?.kind === 'color' &&
                (control.hex === change.value ||
                    colorReport(state) !== colorReport(before.state ?? {}))
            )
        default:
            return control?.kind === 'toggle' && control.on === change.value
    }
}
