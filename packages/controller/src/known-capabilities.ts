import type { CapabilityCurrentState, CapabilityView } from '@nemu/protocol'
import { useEffect, useState } from 'react'
import type { ControllerConnection } from './connection.ts'
import { useController } from './provider.tsx'

const NONE: readonly CapabilityCurrentState[] = []

type Known = {
    connection: ControllerConnection
    view: CapabilityView
    current: boolean
}

export function useKnownCapabilities(): {
    capabilities: readonly CapabilityCurrentState[]
    current: boolean
} {
    const { connection } = useController()
    const [known, setKnown] = useState<Known | null>(() => {
        const view = connection.getCapabilityView()
        return view && { connection, view, current: true }
    })

    useEffect(
        () =>
            connection.subscribeCapabilityView((view) =>
                setKnown((last) => {
                    if (view) return { connection, view, current: true }
                    return last?.connection === connection
                        ? { ...last, current: false }
                        : null
                })
            ),
        [connection]
    )

    return known?.connection === connection
        ? { capabilities: known.view.capabilities, current: known.current }
        : { capabilities: NONE, current: false }
}
