import {
    type DeviceKind,
    type DeviceOutlet,
    deviceKind,
    deviceOutlets,
} from '@nemu/controller'
import {
    type CapabilityCurrentState,
    type Device,
    measurementsForDevice,
    type ScopedMeasurement,
} from '@nemu/protocol'

type Metered = { power?: number; energy?: number }

export type PresentedDevice = Device &
    Metered & {
        category: DeviceKind
        outlets?: (DeviceOutlet & Metered)[]
    }

export function presentDevice(
    device: Device,
    capabilities: readonly CapabilityCurrentState[] = []
): PresentedDevice {
    const measurements = measurementsForDevice(device, capabilities)
    return {
        ...device,
        ...meteredBy(measurements),
        category: deviceKind(device),
        outlets: deviceOutlets(device).map((outlet) => ({
            ...outlet,
            ...meteredBy(measurements, outlet.id),
        })),
    }
}

function meteredBy(
    measurements: readonly ScopedMeasurement[],
    componentId?: string
): Metered {
    const only = (kind: ScopedMeasurement['kind']) => {
        const matches = measurements.filter(
            (measurement) =>
                measurement.componentId === componentId &&
                measurement.kind === kind
        )
        return matches.length === 1 ? matches[0]?.quantity : undefined
    }
    const imported = only('importedEnergy')
    return {
        power: only('power'),
        energy: imported === undefined ? undefined : imported / 1000,
    }
}
