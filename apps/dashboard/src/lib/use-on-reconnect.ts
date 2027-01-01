import { useController } from '@nemu/controller'
import { useEffect, useRef } from 'react'

export function useConnected(): boolean {
    const { mode } = useController().status
    return mode === 'lan' || mode === 'relay'
}

export function useOnReconnect(run: () => void): void {
    const connected = useConnected()
    const wasConnected = useRef(connected)

    useEffect(() => {
        const reconnected = connected && !wasConnected.current
        wasConnected.current = connected
        if (reconnected) run()
    }, [connected, run])
}

export function useOnConnect(run: () => void): void {
    const connected = useConnected()

    useEffect(() => {
        if (connected) run()
    }, [connected, run])
}
