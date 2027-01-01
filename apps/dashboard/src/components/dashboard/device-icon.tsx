import type { Device } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import {
    BatteryLowIcon,
    BatteryMediumIcon,
    LightbulbIcon,
    RadioIcon,
    ThermometerIcon,
    UnplugIcon,
} from 'lucide-react'
import type { DeviceCategory } from '~/lib/device-presentation'

export function DeviceIcon({
    category,
    className = 'size-5',
}: {
    category: DeviceCategory
    className?: string
}) {
    if (category === 'light') {
        return <LightbulbIcon className={className} />
    }

    if (category === 'climate') {
        return <ThermometerIcon className={className} />
    }

    if (category === 'outlet') {
        return <UnplugIcon className={className} />
    }

    return <RadioIcon className={className} />
}

export function DeviceBatteryIcon({
    device,
    level,
    className,
}: {
    device: Device
    level: number
    className?: string
}) {
    const low = level === 0 || device.state?.battery_low === true
    const Icon = low ? BatteryLowIcon : BatteryMediumIcon
    return (
        <>
            <Icon
                aria-hidden
                className={cn(className, low && 'text-warning')}
            />
            {low ? 'Low battery · ' : null}
        </>
    )
}
