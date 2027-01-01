import type { CapabilityCurrentState, Device } from '@nemu/protocol'
import {
    controlsForDevice,
    type DeviceControl,
    powerControl,
} from './device-controls.ts'
import {
    availableQuantity,
    deviceCapabilities,
    wordReading,
} from './device-readings.ts'
import { finiteNumber } from './device-state.ts'
import { formatPower } from './energy.ts'

export function deviceStatus(
    device: Device,
    options: {
        capabilities?: readonly CapabilityCurrentState[]
        lastKnown?: boolean
    } = {}
): string {
    const status = reportedStatus(device, options.capabilities ?? [])
    return options.lastKnown ? `Last known · ${status}` : status
}

export function isLit(device: Device, lastKnown: boolean): boolean {
    return device.online && !lastKnown && powerControl(device)?.on === true
}

export function isAnyOn(device: Device): boolean {
    return controlsForDevice(device).some(
        (control) => control.kind === 'toggle' && control.on
    )
}

export function powerInStatus(
    device: Device,
    capabilities: readonly CapabilityCurrentState[]
): CapabilityCurrentState | undefined {
    const controls = controlsForDevice(device)
    if (
        !device.online ||
        controls[0]?.kind !== 'toggle' ||
        controls[0].key === 'power'
    ) {
        return undefined
    }
    const totals = deviceCapabilities(device, capabilities).filter(
        (capability) =>
            capability.kind === 'power' &&
            capability.physicalScope.kind === 'device' &&
            availableQuantity(capability) !== undefined
    )
    return totals.length === 1 ? totals[0] : undefined
}

function reportedStatus(
    device: Device,
    capabilities: readonly CapabilityCurrentState[]
): string {
    if (!device.online) return 'Offline'
    const controls = controlsForDevice(device)
    const toggles = controls.filter((control) => control.kind === 'toggle')
    const power = toggles.find(({ key }) => key === 'power')
    if (toggles.length > 0 && !power) {
        const total = powerInStatus(device, capabilities)
        const watts = total && availableQuantity(total)
        return joined([
            `${toggles.filter(({ on }) => on).length} of ${toggles.length} on`,
            watts === undefined ? undefined : formatPower(watts),
        ])
    }
    if (power) {
        return power.on ? joined(['On', ...lightOf(device, controls)]) : 'Off'
    }
    return (
        wordReading(device) ||
        joined(climateOf(device)) ||
        joined(lightOf(device, controls)) ||
        'Online'
    )
}

function lightOf(
    { state }: Device,
    controls: readonly DeviceControl[]
): (string | undefined)[] {
    const level = (key: string) => {
        const control = controls.find((candidate) => candidate.key === key)
        return control?.kind === 'level'
            ? control.format(control.value)
            : undefined
    }
    const color = controls.find((control) => control.kind === 'color')?.hex
    const inColorMode = state?.color_mode === 'xy' || state?.color_mode === 'hs'
    const temperature = level('colorTemp')
    return [
        level('brightness'),
        inColorMode ? (color ?? temperature) : (temperature ?? color),
    ]
}

function climateOf({ state }: Device): (string | undefined)[] {
    const temperature =
        finiteNumber(state?.temperature) ??
        finiteNumber(state?.local_temperature)
    const humidity = finiteNumber(state?.humidity)
    return [
        temperature === undefined ? undefined : `${oneDecimal(temperature)}°`,
        humidity === undefined
            ? undefined
            : `${oneDecimal(humidity)}% humidity`,
    ]
}

function joined(parts: readonly (string | undefined)[]): string {
    return parts.filter(Boolean).join(' · ')
}

function oneDecimal(value: number): string {
    return Number(value.toFixed(1)).toString()
}
