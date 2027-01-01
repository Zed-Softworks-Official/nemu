import { useController } from '@nemu/controller'
import type { CommandResult, Device, DeviceState } from '@nemu/protocol'
import { useCallback, useEffect, useRef } from 'react'
import { commandControl, reportsRequested } from '~/lib/command-confirmation'

export const CONFIRMATION_WINDOW_MS = 35_000

export class UnconfirmedCommandError extends Error {}

type Waiting = {
    payload: DeviceState
    before: Device
    requestId?: string
    timer?: ReturnType<typeof setTimeout>
    ambiguous: boolean
    failed?: boolean
}

type Handlers = {
    onConfirmed: (payload: DeviceState, errorsLeft: boolean) => void
    onFailure: (error: Error, payload: DeviceState) => void
}

export function useCommandConfirmation(
    device: Device | undefined,
    handlers: Handlers
) {
    const { connection } = useController()
    const waiting = useRef(new Map<string, Waiting>())
    const latest = useRef({ device, handlers })
    latest.current = { device, handlers }

    const fail = useCallback((entry: Waiting, error: Error) => {
        clearTimeout(entry.timer)
        entry.failed = true
        latest.current.handlers.onFailure(error, entry.payload)
    }, [])

    const confirmReported = useCallback(() => {
        const { device, handlers } = latest.current
        if (!device) return
        for (const [control, entry] of waiting.current) {
            if (!reportsRequested(entry.payload, device, entry.before)) {
                entry.ambiguous = false
                continue
            }
            if (entry.ambiguous) continue
            clearTimeout(entry.timer)
            waiting.current.delete(control)
            handlers.onConfirmed(
                entry.payload,
                [...waiting.current.values()].some(({ failed }) => failed)
            )
        }
    }, [])

    const track = useCallback(
        (payload: DeviceState) => {
            const { device } = latest.current
            const control = commandControl(payload)
            const drop = (key: string) => {
                clearTimeout(waiting.current.get(key)?.timer)
                waiting.current.delete(key)
            }
            const replaced = waiting.current.get(control)
            drop(control)
            if (control === 'power' && payload.state === 'OFF') {
                drop('brightness')
            }
            const entry: Waiting | undefined = device && {
                payload,
                before: device,
                ambiguous: replaced !== undefined && !replaced.failed,
            }
            if (entry) waiting.current.set(control, entry)
            const current = () =>
                entry !== undefined && waiting.current.get(control) === entry

            return {
                accepted({ requestId }: CommandResult) {
                    if (!entry || !current()) return
                    entry.requestId = requestId
                    entry.timer = setTimeout(() => {
                        entry.ambiguous = false
                        confirmReported()
                        if (!current()) return
                        fail(
                            entry,
                            new UnconfirmedCommandError(
                                'The Device did not report the change.'
                            )
                        )
                    }, CONFIRMATION_WINDOW_MS)
                    confirmReported()
                },
                failed(error: Error) {
                    if (entry && current()) fail(entry, error)
                },
            }
        },
        [confirmReported, fail]
    )

    useEffect(confirmReported, [device, confirmReported])

    useEffect(
        () =>
            connection.subscribeEvents((event) => {
                if (event.type !== 'commandResult' || event.ok) return
                for (const entry of waiting.current.values()) {
                    if (entry.requestId !== event.requestId) continue
                    fail(
                        entry,
                        new Error(
                            event.error?.message ??
                                'The Controller couldn’t carry out the Command.'
                        )
                    )
                }
            }),
        [connection, fail]
    )

    const deviceId = device?.id
    useEffect(() => {
        const entries = waiting.current
        return () => {
            for (const { timer } of entries.values()) clearTimeout(timer)
            entries.clear()
        }
    }, [deviceId])

    return track
}
