import type {
    CommandResult,
    Device,
    DeviceCommand,
    DeviceEvent,
    DeviceState,
} from '@nemu/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
    answerFromError,
    answerFromResult,
    type CommandAnswer,
    type CommandProgress,
    UNCONFIRMED_MESSAGE,
} from './command-outcome.ts'
import type { AccessClientWord } from './copy.ts'

export type TrackedCommand<Desired = boolean | number> = {
    desired: Desired
} & CommandProgress

export type CommandRequest<Desired> = {
    deviceId: string
    control: string
    desired: Desired
    payload: DeviceState
    supersedes?: readonly string[]
    reportedBy: (device: Device) => boolean
}

export type CommandTracker<Desired> = {
    commandFor: (
        deviceId: string,
        control: string
    ) => TrackedCommand<Desired> | undefined
    send: (request: CommandRequest<Desired>) => Promise<void>
    dismiss: (deviceId: string, control: string) => void
}

export const CONFIRMATION_WINDOW_MS = 35_000
const CONFIRMED_DISPLAY_MS = 2_500

function commandKey(deviceId: string, control: string): string {
    return `${deviceId}/${control}`
}

export function isInFlight(command: CommandProgress | undefined): boolean {
    return command?.phase === 'sending' || command?.phase === 'pending'
}

export function useCommandTracker<Desired = boolean | number>(options: {
    devices: Device[] | undefined
    live: boolean
    accessClient: AccessClientWord
    sendCommand: (command: DeviceCommand) => Promise<CommandResult>
    subscribeEvents: (cb: (event: DeviceEvent) => void) => () => void
    confirmationWindowMs?: number
}): CommandTracker<Desired> {
    const {
        devices,
        live,
        accessClient,
        sendCommand,
        subscribeEvents,
        confirmationWindowMs = CONFIRMATION_WINDOW_MS,
    } = options
    const [commands, setCommands] = useState<
        Record<string, TrackedCommand<Desired>>
    >({})
    const commandsRef = useRef(commands)
    commandsRef.current = commands
    const devicesRef = useRef(devices)
    devicesRef.current = devices
    const liveRef = useRef(live)
    liveRef.current = live
    const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
    const attempts = useRef(new Map<string, number>())
    const requests = useRef(new Map<string, CommandRequest<Desired>>())
    const requestIds = useRef(new Map<string, string>())

    const clearTimer = useCallback((key: string) => {
        const timer = timers.current.get(key)
        if (timer) clearTimeout(timer)
        timers.current.delete(key)
    }, [])

    const clear = useCallback(
        (key: string) => {
            clearTimer(key)
            setCommands((current) => {
                const { [key]: _removed, ...rest } = current
                return rest
            })
        },
        [clearTimer]
    )

    const update = useCallback((key: string, next: TrackedCommand<Desired>) => {
        commandsRef.current = { ...commandsRef.current, [key]: next }
        setCommands((current) => ({ ...current, [key]: next }))
    }, [])

    const confirm = useCallback(
        (key: string, desired: Desired) => {
            clearTimer(key)
            update(key, { phase: 'confirmed', desired })
            timers.current.set(
                key,
                setTimeout(() => clear(key), CONFIRMED_DISPLAY_MS)
            )
        },
        [clear, clearTimer, update]
    )

    const isReported = useCallback((key: string) => {
        const request = requests.current.get(key)
        const device = devicesRef.current?.find(
            (item) => item.id === request?.deviceId
        )
        return device !== undefined && request?.reportedBy(device) === true
    }, [])

    const applyAnswer = useCallback(
        (key: string, desired: Desired, answer: CommandAnswer) => {
            if (answer.phase === 'confirmed') {
                confirm(key, desired)
                return
            }
            if (answer.phase !== 'pending' && answer.phase !== 'unconfirmed') {
                update(key, { ...answer, desired })
                return
            }
            if (isReported(key)) {
                confirm(key, desired)
                return
            }
            if (answer.phase === 'unconfirmed') {
                update(key, { ...answer, desired })
                return
            }
            update(key, { phase: 'pending', desired })
            timers.current.set(
                key,
                setTimeout(() => {
                    timers.current.delete(key)
                    update(key, {
                        phase: 'unconfirmed',
                        message: UNCONFIRMED_MESSAGE,
                        desired,
                    })
                }, confirmationWindowMs)
            )
        },
        [confirm, confirmationWindowMs, isReported, update]
    )

    useEffect(() => {
        if (!devices) return
        for (const [key, { phase, desired }] of Object.entries(
            commandsRef.current
        )) {
            if (phase !== 'pending' && phase !== 'unconfirmed') continue
            if (isReported(key)) confirm(key, desired)
        }
    }, [devices, confirm, isReported])

    useEffect(
        () =>
            subscribeEvents((event) => {
                if (event.type !== 'commandResult' || event.ok) return
                for (const [key, requestId] of requestIds.current) {
                    const command = commandsRef.current[key]
                    if (
                        requestId !== event.requestId ||
                        command?.phase !== 'pending'
                    ) {
                        continue
                    }
                    clearTimer(key)
                    applyAnswer(
                        key,
                        command.desired,
                        answerFromResult(event, accessClient)
                    )
                }
            }),
        [accessClient, applyAnswer, clearTimer, subscribeEvents]
    )

    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        const active = timers.current
        return () => {
            mounted.current = false
            for (const timer of active.values()) clearTimeout(timer)
            active.clear()
        }
    }, [])

    const dismiss = useCallback(
        (deviceId: string, control: string) => {
            const key = commandKey(deviceId, control)
            attempts.current.set(key, (attempts.current.get(key) ?? 0) + 1)
            clear(key)
        },
        [clear]
    )

    const send = useCallback(
        async (request: CommandRequest<Desired>) => {
            const { deviceId, desired, payload } = request
            const key = commandKey(deviceId, request.control)
            if (!liveRef.current || isInFlight(commandsRef.current[key])) return
            for (const control of request.supersedes ?? []) {
                if (
                    isInFlight(
                        commandsRef.current[commandKey(deviceId, control)]
                    )
                ) {
                    dismiss(deviceId, control)
                }
            }
            clearTimer(key)
            requests.current.set(key, request)
            requestIds.current.delete(key)
            const attempt = (attempts.current.get(key) ?? 0) + 1
            attempts.current.set(key, attempt)
            update(key, { phase: 'sending', desired })
            timers.current.set(
                key,
                setTimeout(() => {
                    attempts.current.set(key, attempt + 1)
                    timers.current.delete(key)
                    applyAnswer(
                        key,
                        desired,
                        answerFromError(null, accessClient)
                    )
                }, confirmationWindowMs)
            )
            let answer: CommandAnswer
            try {
                const result = await sendCommand({ deviceId, payload })
                if (attempts.current.get(key) === attempt) {
                    requestIds.current.set(key, result.requestId)
                }
                answer = answerFromResult(result, accessClient)
            } catch (error) {
                answer = answerFromError(error, accessClient)
            }
            if (!mounted.current || attempts.current.get(key) !== attempt) {
                return
            }
            clearTimer(key)
            applyAnswer(key, desired, answer)
        },
        [
            accessClient,
            applyAnswer,
            clearTimer,
            confirmationWindowMs,
            dismiss,
            sendCommand,
            update,
        ]
    )

    const commandFor = useCallback(
        (deviceId: string, control: string) =>
            commands[commandKey(deviceId, control)],
        [commands]
    )

    return { commandFor, send, dismiss }
}
