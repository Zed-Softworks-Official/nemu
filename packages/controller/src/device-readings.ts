import {
    type CapabilityCurrentState,
    canonicalQuantity,
    type Device,
} from '@nemu/protocol'
import { fieldLabel } from './automation-text.ts'
import {
    deviceOutlets,
    finiteNumber,
    firstText,
    onOff,
    sentenceCase,
} from './device-state.ts'
import { formatEnergy } from './energy.ts'

const UNKNOWN = 'Unknown'

export type DeviceReading = {
    id: string
    label: string
    reading: string | null
}

const inUnit = (unit: string) => (quantity: number) =>
    `${formatQuantity(quantity)} ${unit}`

const kilowattHours = (wattHours: number) => formatEnergy(wattHours / 1000)

const CAPABILITY_PRESENTATION: Record<
    CapabilityCurrentState['kind'],
    { label: string; format: (quantity: number) => string }
> = {
    power: { label: 'Power draw', format: inUnit('W') },
    importedEnergy: { label: 'Energy used', format: kilowattHours },
    exportedEnergy: { label: 'Energy returned', format: kilowattHours },
    voltage: { label: 'Voltage', format: inUnit('V') },
    current: { label: 'Current', format: inUnit('A') },
}

export function deviceCapabilities(
    { protocol, externalId }: Device,
    capabilities: readonly CapabilityCurrentState[]
): CapabilityCurrentState[] {
    return capabilities.filter(
        ({ device }) =>
            device.protocol === protocol && device.externalId === externalId
    )
}

export function availableQuantity({
    availability,
    value,
}: CapabilityCurrentState): number | undefined {
    return availability.status === 'available' && value !== undefined
        ? canonicalQuantity(value)
        : undefined
}

export function capabilitiesForDevice(
    device: Device,
    capabilities: readonly CapabilityCurrentState[]
): DeviceReading[] {
    const outlets = deviceOutlets(device)
    return deviceCapabilities(device, capabilities).map((capability) => {
        const { label, format } = CAPABILITY_PRESENTATION[capability.kind]
        const scope = capability.physicalScope
        const component =
            scope.kind === 'component'
                ? (outlets.find(({ id }) => id === scope.componentId)?.name ??
                  scope.componentId)
                : null
        const quantity = availableQuantity(capability)
        return {
            id: capability.capabilityId,
            label: component === null ? label : `${label} (${component})`,
            reading: quantity === undefined ? null : format(quantity),
        }
    })
}

type Words = readonly [whenTrue: string, whenFalse: string]

type StateReading = { label: string; unit?: string; words?: Words }

const DETECTED: Words = ['Detected', 'Clear']

const STATE_READINGS: Record<string, StateReading> = {
    temperature: { label: 'Temperature', unit: '°C' },
    local_temperature: { label: 'Temperature', unit: '°C' },
    occupied_heating_setpoint: { label: 'Heat to', unit: '°C' },
    occupied_cooling_setpoint: { label: 'Cool to', unit: '°C' },
    current_heating_setpoint: { label: 'Heat to', unit: '°C' },
    system_mode: { label: 'Mode' },
    running_state: { label: 'Activity' },
    fan_mode: { label: 'Fan' },
    humidity: { label: 'Humidity', unit: '%' },
    soil_moisture: { label: 'Soil moisture', unit: '%' },
    pressure: { label: 'Pressure', unit: 'hPa' },
    illuminance: { label: 'Illuminance', unit: 'lx' },
    co2: { label: 'CO₂', unit: 'ppm' },
    pm25: { label: 'PM2.5', unit: 'µg/m³' },
    contact: { label: 'Contact', words: ['Closed', 'Open'] },
    occupancy: { label: 'Motion', words: DETECTED },
    presence: { label: 'Presence', words: DETECTED },
    water_leak: { label: 'Water leak', words: DETECTED },
    smoke: { label: 'Smoke', words: DETECTED },
    gas: { label: 'Gas', words: DETECTED },
    carbon_monoxide: { label: 'Carbon monoxide', words: DETECTED },
    vibration: { label: 'Vibration', words: DETECTED },
    tamper: { label: 'Tamper', words: DETECTED },
    lock_state: { label: 'Lock' },
    state: { label: 'State' },
    position: { label: 'Position', unit: '%' },
    tilt: { label: 'Tilt', unit: '%' },
    battery: { label: 'Battery', unit: '%' },
    battery_low: { label: 'Battery level', words: ['Low', 'OK'] },
}

export function stateReadingsForDevice({ state }: Device): DeviceReading[] {
    return Object.entries(STATE_READINGS).flatMap(([key, presentation]) => {
        const value = state?.[key]
        if (key === 'state' && onOff(value) !== undefined) return []
        const reading = stateReading(value, presentation)
        return reading === null
            ? []
            : [{ id: `state:${key}`, label: presentation.label, reading }]
    })
}

function stateReading(
    value: unknown,
    { unit, words }: StateReading
): string | null {
    if (typeof value === 'boolean') return words ? words[value ? 0 : 1] : null
    const number = finiteNumber(value)
    if (number !== undefined) {
        const suffix = unit === '%' ? '%' : unit ? ` ${unit}` : ''
        return `${formatQuantity(number)}${suffix}`
    }
    const text = firstText(value)
    return text === undefined ? null : sentenceCase(text)
}

const DETECTIONS = [
    'occupancy',
    'presence',
    'water_leak',
    'smoke',
    'gas',
    'carbon_monoxide',
    'vibration',
]

export function wordReading({ state }: Device): string | undefined {
    if (typeof state?.contact === 'boolean') {
        return state.contact ? 'Closed' : 'Open'
    }
    const reported = DETECTIONS.map((key) => state?.[key]).filter(
        (value) => typeof value === 'boolean'
    )
    if (reported.length === 0) return undefined
    return DETECTED[reported.includes(true) ? 0 : 1]
}

export function readingText(
    { reading }: DeviceReading,
    current: boolean
): string {
    if (reading === null) return UNKNOWN
    return current ? reading : `${reading} (last known)`
}

export function noReadingsText({ state }: Device): string {
    return Object.keys(state ?? {}).length > 0
        ? 'This Device reports nothing this app can show yet.'
        : 'This Device hasn’t reported its state to the Controller yet. It appears here as soon as it does.'
}

export type DeviceBattery = { low: boolean; text: string }

export function deviceBattery({ state }: Device): DeviceBattery | null {
    const level = finiteNumber(state?.battery)
    const low = level === 0 || state?.battery_low === true
    if (level === undefined && !low) return null
    const percent = level === undefined ? null : `${formatQuantity(level)}%`
    return {
        low,
        text: [low ? 'Low battery' : null, percent].filter(Boolean).join(' · '),
    }
}

export function deviceDetails({
    type,
    protocol,
    model,
    state,
}: Device): { label: string; value: string }[] {
    return [
        { label: 'Type', value: fieldLabel(type) },
        { label: 'Protocol', value: protocol ? fieldLabel(protocol) : UNKNOWN },
        { label: 'Model', value: firstText(model) ?? UNKNOWN },
        {
            label: 'Manufacturer',
            value: firstText(state?.manufacturer, state?.vendor) ?? UNKNOWN,
        },
    ]
}

function formatQuantity(value: number): string {
    return Number(value.toFixed(2)).toString()
}
