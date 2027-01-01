import { sortRooms, useController } from '@nemu/controller'
import type { Room } from '@nemu/protocol'
import { useCallback, useEffect, useState } from 'react'
import { asError, isConnected } from './device-states'

export function useRooms(): {
    rooms: Room[] | undefined
    error: Error | null
    refresh: () => Promise<void>
} {
    const { getRooms, status } = useController()
    const [rooms, setRooms] = useState<Room[] | undefined>(undefined)
    const [error, setError] = useState<Error | null>(null)
    const connected = isConnected(status)

    const refresh = useCallback(async () => {
        try {
            setRooms(sortRooms(await getRooms()))
            setError(null)
        } catch (cause) {
            setError(asError(cause))
        }
    }, [getRooms])

    useEffect(() => {
        if (connected) void refresh()
    }, [connected, refresh])

    return { rooms, error, refresh }
}
