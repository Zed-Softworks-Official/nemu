import type { Device, DeviceType } from '@nemu/protocol'

export type DeviceKind = 'light' | 'climate' | 'outlet' | 'sensor' | 'other'

const KIND_BY_TYPE: Record<DeviceType, DeviceKind> = {
    light: 'light',
    switch: 'outlet',
    strip: 'outlet',
    climate: 'climate',
    contact: 'sensor',
    occupancy: 'sensor',
    sensor: 'sensor',
    lock: 'other',
    cover: 'other',
    fan: 'other',
    other: 'other',
}

export function deviceKind(device: Pick<Device, 'type'>): DeviceKind {
    return KIND_BY_TYPE[device.type]
}

export const deviceKindLabel: Record<DeviceKind, string> = {
    light: 'Lights',
    climate: 'Climate',
    outlet: 'Outlets',
    sensor: 'Sensors',
    other: 'Other',
}
