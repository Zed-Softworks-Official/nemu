import { useController } from '@nemu/controller'
import { useEffect, useRef } from 'react'

import { isConnected } from '~/lib/connection'

export function useOnReconnect(run: () => void): void {
    const { status } = useController()
    const live = isConnected(status)
    const wasLive = useRef(live)

    useEffect(() => {
        const reconnected = live && !wasLive.current
        wasLive.current = live
        if (reconnected) run()
    }, [live, run])
}
