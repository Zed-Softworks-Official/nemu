'use client'

import { useController } from '@nemu/controller'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Switch } from '@nemu/ui/components/switch'
import { cn } from '@nemu/ui/lib/utils'
import { BatteryMediumIcon } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { powerPayload } from '~/lib/device-commands'
import type { PresentedDevice } from '~/lib/device-presentation'
import { DeviceIcon } from './device-icon'
import { useCommandConfirmation } from './use-command-confirmation'

export function DeviceCard({ device }: { device: PresentedDevice }) {
    const { sendCommand, status } = useController()
    const [pendingPower, setPendingPower] = useState<boolean | null>(null)
    const [error, setError] = useState<Error | null>(null)
    const checked = pendingPower ?? device.enabled
    const canToggle =
        device.supportsPower &&
        (status.mode === 'lan' || status.mode === 'relay')

    const track = useCommandConfirmation(device, {
        onConfirmed: (_payload, errorsLeft) => {
            setPendingPower(null)
            if (!errorsLeft) setError(null)
        },
        onFailure: (nextError) => {
            setPendingPower(null)
            setError(nextError)
        },
    })

    async function handleToggle(next: boolean) {
        setPendingPower(next)
        setError(null)
        const payload = powerPayload(next)
        const command = track(payload)
        try {
            const result = await sendCommand({ deviceId: device.id, payload })
            if (!result.ok) {
                throw new Error(
                    result.error?.message ?? 'Command failed on the controller'
                )
            }
            command.accepted(result)
        } catch (nextError) {
            command.failed(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        }
    }

    const lit = device.online && device.supportsPower && checked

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
                    <DeviceIcon category={device.category} />
                </div>
                {device.supportsPower ? (
                    <Switch
                        aria-label={`Toggle ${device.name}`}
                        checked={checked}
                        className="z-10"
                        disabled={!canToggle}
                        onCheckedChange={(next) => void handleToggle(next)}
                    />
                ) : null}
            </CardContent>
            <CardContent>
                <Link
                    aria-label={`Open ${device.name}`}
                    className="block truncate font-medium outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset"
                    href={`/devices/${device.id}`}
                >
                    {device.name}
                </Link>
                <div className="mt-0.5 flex min-w-0 items-center gap-2 text-muted-foreground text-xs">
                    <span className="truncate">
                        {device.online ? device.summary : 'Offline'}
                    </span>
                    {device.battery ? (
                        <span className="ml-auto flex shrink-0 items-center gap-1 tabular-nums">
                            <BatteryMediumIcon className="size-3.5" />
                            {device.battery}%
                        </span>
                    ) : null}
                </div>
                {error ? (
                    <p className="mt-1 text-destructive text-xs" role="alert">
                        {error.message}
                    </p>
                ) : null}
            </CardContent>
        </Card>
    )
}
