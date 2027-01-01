import { type DeviceKind, deviceBattery } from '@nemu/controller'
import type { Device } from '@nemu/protocol'
import {
    BatteryLowIcon,
    BatteryMediumIcon,
    LightbulbIcon,
    type LucideIcon,
    RadioIcon,
    ThermometerIcon,
    UnplugIcon,
} from 'lucide-react'

const ICON: Record<DeviceKind, LucideIcon> = {
    light: LightbulbIcon,
    climate: ThermometerIcon,
    outlet: UnplugIcon,
    sensor: RadioIcon,
    other: RadioIcon,
}

export function DeviceIcon({
    category,
    className = 'size-5',
}: {
    category: DeviceKind
    className?: string
}) {
    const Icon = ICON[category]
    return <Icon className={className} />
}

export function DeviceBattery({ device }: { device: Device }) {
    const battery = deviceBattery(device)
    if (!battery) return null
    const Icon = battery.low ? BatteryLowIcon : BatteryMediumIcon
    return (
        <span className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs tabular-nums">
            <Icon
                aria-hidden
                className={battery.low ? 'size-4 text-warning' : 'size-4'}
            />
            {battery.low ? null : <span className="sr-only">Battery</span>}
            <span>{battery.text}</span>
        </span>
    )
}
