'use client'

import {
    deviceKind,
    deviceStatus,
    isInFlight,
    isLit,
    powerControl,
    useController,
} from '@nemu/controller'
import type { CapabilityCurrentState, Device } from '@nemu/protocol'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Switch } from '@nemu/ui/components/switch'
import { cn } from '@nemu/ui/lib/utils'
import Link from 'next/link'
import { DeviceCommandStatus } from './device-command-status'
import { DeviceBattery, DeviceIcon } from './device-icon'
import { isConnected } from './device-states'
import { useCommandConfirmation } from './use-command-confirmation'

export function DeviceCard({
    device,
    capabilities,
    refreshFailed = false,
}: {
    device: Device
    capabilities?: readonly CapabilityCurrentState[]
    refreshFailed?: boolean
}) {
    const { status } = useController()
    const stale = refreshFailed || !isConnected(status)
    const canSend = device.online && !stale
    const commands = useCommandConfirmation(device, canSend)
    const power = powerControl(device)
    const lit = isLit(device, stale)

    return (
        <Card
            className="relative gap-3 transition-colors hover:ring-foreground/20 data-[lit=true]:bg-primary/10 data-[lit=true]:ring-primary/25 data-[lit=true]:hover:ring-primary/45"
            data-lit={lit}
            size="sm"
        >
            <CardContent className="flex items-center justify-between gap-3">
                <div
                    className={cn(
                        'flex size-10 items-center justify-center rounded-sm transition-colors',
                        lit
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-muted text-muted-foreground'
                    )}
                >
                    <DeviceIcon category={deviceKind(device)} />
                </div>
                {power ? (
                    <Switch
                        aria-label={`${device.name} ${power.label}`}
                        checked={power.on}
                        className="z-10"
                        disabled={
                            !canSend || isInFlight(commands.commandFor(power))
                        }
                        onCheckedChange={(next) =>
                            commands.send(power.change(next))
                        }
                    />
                ) : null}
            </CardContent>
            <CardContent className="space-y-3">
                <div>
                    <Link
                        aria-label={`Open ${device.name}`}
                        className={cn(
                            'block truncate font-medium outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-3 focus-visible:after:ring-ring focus-visible:after:ring-inset',
                            !canSend && 'text-muted-foreground'
                        )}
                        href={`/devices/${device.id}`}
                    >
                        {device.name}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-muted-foreground text-xs tabular-nums">
                        {device.online || stale ? null : (
                            <span className="size-1.5 shrink-0 rounded-full bg-warning" />
                        )}
                        <span>
                            {deviceStatus(device, {
                                capabilities,
                                lastKnown: stale,
                            })}
                        </span>
                        <DeviceBattery device={device} />
                    </div>
                </div>
                {power ? (
                    <DeviceCommandStatus commands={commands} control={power} />
                ) : null}
            </CardContent>
        </Card>
    )
}
