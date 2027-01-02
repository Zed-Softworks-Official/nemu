import { type FollowedUpdate, useController } from '@nemu/controller'
import { createContext, type ReactNode, useContext, useState } from 'react'

type InstallAccepted = { accepted: boolean; accept: () => void }

const InstallAcceptedContext = createContext<InstallAccepted | null>(null)

export function InstallAcceptedProvider({ children }: { children: ReactNode }) {
    const { followedUpdate } = useController()
    const [acceptedDuring, setAcceptedDuring] = useState<FollowedUpdate | null>(
        null
    )
    return (
        <InstallAcceptedContext.Provider
            value={{
                accepted: acceptedDuring === followedUpdate,
                accept: () => setAcceptedDuring(followedUpdate),
            }}
        >
            {children}
        </InstallAcceptedContext.Provider>
    )
}

export function useInstallAccepted(): InstallAccepted {
    const value = useContext(InstallAcceptedContext)
    if (!value) {
        throw new Error(
            'useInstallAccepted must be used inside an InstallAcceptedProvider'
        )
    }
    return value
}
