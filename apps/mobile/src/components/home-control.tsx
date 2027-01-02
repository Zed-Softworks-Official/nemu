import {
    CONFIRMATION_WINDOW_MS,
    commandRequest,
    type DeviceChange,
    type DeviceControl,
    sortRooms,
    type TrackedCommand,
    useCommandTracker,
    useController,
    useDevices,
    useKnownCapabilities,
} from '@nemu/controller'
import type {
    CapabilityCurrentState,
    ConnectionStatus,
    Device,
    DeviceEvent,
    Room,
} from '@nemu/protocol'
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useState,
} from 'react'
import { AppState } from 'react-native'

import { errorMessage, isConnected } from '~/lib/connection'

type HomeControlValue = {
    status: ConnectionStatus
    live: boolean
    stale: boolean
    devices: Device[] | undefined
    rooms: Room[] | undefined
    roomsFailed: boolean
    capabilities: readonly CapabilityCurrentState[]
    capabilitiesCurrent: boolean
    loadFailed: boolean
    loadError: string | null
    reconnect: () => void
    commandFor: (
        device: Device,
        control: DeviceControl
    ) => TrackedCommand<DeviceChange> | undefined
    sendChange: (device: Device, change: DeviceChange) => void
    dismissCommand: (device: Device, control: DeviceControl) => void
    refreshInventory: () => Promise<void>
    notice: string | null
    showNotice: (message: string) => void
    dismissNotice: () => void
    setupState: (key: string) => SetupState
    setSetupState: (key: string, state: SetupState) => void
}

export type SetupState =
    | { phase: 'idle' }
    | { phase: 'saving' }
    | { phase: 'done'; message: string }
    | { phase: 'failed'; message: string }

const IDLE: SetupState = { phase: 'idle' }

const HomeControlContext = createContext<HomeControlValue | null>(null)

export function HomeControlProvider({
    children,
    confirmationWindowMs = CONFIRMATION_WINDOW_MS,
}: {
    children: ReactNode
    confirmationWindowMs?: number
}) {
    const { connection, getRooms, reprobe, sendCommand } = useController()
    const { devices, error, refresh: refreshDevices, status } = useDevices()
    const { capabilities, current: capabilitiesCurrent } =
        useKnownCapabilities()
    const [rooms, setRooms] = useState<Room[] | undefined>(undefined)
    const [roomsFailed, setRoomsFailed] = useState(false)
    const [notice, setNotice] = useState<string | null>(null)
    const [setupStates, setSetupStates] = useState<Record<string, SetupState>>(
        {}
    )
    const setupState = useCallback(
        (key: string) => setupStates[key] ?? IDLE,
        [setupStates]
    )
    const setSetupState = useCallback((key: string, state: SetupState) => {
        setSetupStates((current) => ({ ...current, [key]: state }))
    }, [])
    const live = isConnected(status)

    const refreshRooms = useCallback(async () => {
        try {
            setRooms(sortRooms(await getRooms()))
            setRoomsFailed(false)
        } catch {
            setRoomsFailed(true)
        }
    }, [getRooms])

    useEffect(() => {
        if (live) void refreshRooms()
    }, [live, refreshRooms])

    const refreshInventory = useCallback(async () => {
        await Promise.all([refreshDevices(), refreshRooms()])
    }, [refreshDevices, refreshRooms])

    const dismissNotice = useCallback(() => setNotice(null), [])

    const reconnect = useCallback(() => {
        void reprobe()
    }, [reprobe])

    useEffect(() => {
        const subscription = AppState.addEventListener('change', (next) => {
            if (
                next === 'active' &&
                connection.getStatus().mode === 'offline'
            ) {
                void reprobe()
            }
        })
        return () => subscription.remove()
    }, [connection, reprobe])

    const subscribeEvents = useCallback(
        (cb: (event: DeviceEvent) => void) => connection.subscribeEvents(cb),
        [connection]
    )
    const { commandFor, send, dismiss } = useCommandTracker<DeviceChange>({
        devices,
        live,
        accessClient: 'phone',
        sendCommand,
        subscribeEvents,
        confirmationWindowMs,
    })

    const value = useMemo<HomeControlValue>(
        () => ({
            status,
            live,
            stale: !live && (devices !== undefined || capabilities.length > 0),
            devices,
            rooms,
            roomsFailed,
            capabilities,
            capabilitiesCurrent: live && capabilitiesCurrent,
            loadFailed: live && devices === undefined && error !== null,
            loadError:
                live && error
                    ? errorMessage(error, 'The Controller gave no reason.')
                    : null,
            reconnect,
            commandFor: (device, control) =>
                commandFor(device.id, control.command),
            sendChange: (device, change) => {
                void send(commandRequest(device, change))
            },
            dismissCommand: (device, control) =>
                dismiss(device.id, control.command),
            refreshInventory,
            notice,
            showNotice: setNotice,
            dismissNotice,
            setupState,
            setSetupState,
        }),
        [
            status,
            live,
            devices,
            rooms,
            roomsFailed,
            capabilities,
            capabilitiesCurrent,
            error,
            reconnect,
            commandFor,
            send,
            dismiss,
            refreshInventory,
            notice,
            dismissNotice,
            setupState,
            setSetupState,
        ]
    )

    return (
        <HomeControlContext.Provider value={value}>
            {children}
        </HomeControlContext.Provider>
    )
}

export function useHomeControl(): HomeControlValue {
    const value = useContext(HomeControlContext)
    if (!value) {
        throw new Error(
            'useHomeControl must be used within HomeControlProvider'
        )
    }
    return value
}
