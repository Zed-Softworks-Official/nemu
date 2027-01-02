import {
    type AvailableControllerNetwork,
    type ControllerNetworkView,
    controllerNetworkCopy,
    useControllerNetwork,
} from '@nemu/controller/controller-network'
import type { JoinControllerWifiRequest } from '@nemu/protocol'
import { useSegments } from 'expo-router'
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useState,
} from 'react'

import { showsSettings } from '~/lib/tab-routes'

type ControllerNetworkValue = Omit<ControllerNetworkView, 'join'> & {
    join: (request: JoinControllerWifiRequest) => Promise<boolean>
    joining: boolean
    joinFailure: unknown
    dismissJoinFailure: () => void
}

const ControllerNetworkContext = createContext<ControllerNetworkValue | null>(
    null
)

export function ControllerNetworkProvider({
    children,
}: {
    children: ReactNode
}) {
    const view = useControllerNetwork({
        onScreen: showsSettings(useSegments()),
    })
    const { join: send } = view
    const [joining, setJoining] = useState(false)
    const [joinFailure, setJoinFailure] = useState<unknown>(null)
    if (view.change !== null && joinFailure !== null) setJoinFailure(null)

    const join = useCallback(
        async (request: JoinControllerWifiRequest) => {
            const sent = send(request)
            setJoining(true)
            setJoinFailure(null)
            try {
                await sent
                return true
            } catch (cause) {
                setJoinFailure(cause ?? new Error('Join failed'))
                return false
            } finally {
                setJoining(false)
            }
        },
        [send]
    )
    const dismissJoinFailure = useCallback(() => setJoinFailure(null), [])

    return (
        <ControllerNetworkContext.Provider
            value={{ ...view, join, joining, joinFailure, dismissJoinFailure }}
        >
            {children}
        </ControllerNetworkContext.Provider>
    )
}

export function useControllerNetworkView(): ControllerNetworkValue {
    const value = useContext(ControllerNetworkContext)
    if (!value) {
        throw new Error(
            'useControllerNetworkView must be used within ControllerNetworkProvider'
        )
    }
    return value
}

export function joinWifiTitle(
    savedWifi: AvailableControllerNetwork['savedWifi']
): string {
    return savedWifi ? controllerNetworkCopy.change : controllerNetworkCopy.join
}
