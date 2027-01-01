import {
    commandRequest,
    type DeviceChange,
    type DeviceControl,
    useCommandTracker,
    useController,
} from '@nemu/controller'
import type { Device, DeviceEvent } from '@nemu/protocol'
import { useCallback, useMemo } from 'react'

export type DeviceCommands = ReturnType<typeof useCommandConfirmation>

export function useCommandConfirmation(
    device: Device | undefined,
    live: boolean
) {
    const { connection, sendCommand } = useController()
    const devices = useMemo(() => device && [device], [device])
    const subscribeEvents = useCallback(
        (cb: (event: DeviceEvent) => void) => connection.subscribeEvents(cb),
        [connection]
    )
    const { commandFor, send, dismiss } = useCommandTracker<DeviceChange>({
        devices,
        live,
        accessClient: 'browser',
        sendCommand,
        subscribeEvents,
    })

    return {
        live,
        commandFor: ({ command }: DeviceControl) =>
            device && commandFor(device.id, command),
        send: (change: DeviceChange) => {
            if (device && live) void send(commandRequest(device, change))
        },
        dismiss: ({ command }: DeviceControl) => {
            if (device) dismiss(device.id, command)
        },
    }
}
