import { useControllerSession } from '@nemu/controller'
import type { SessionRole } from '@nemu/protocol'
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useState,
} from 'react'

const MembershipRoleContext = createContext<SessionRole | null | undefined>(
    undefined
)

export function MembershipRoleProvider({ children }: { children: ReactNode }) {
    const role = useControllerSession()?.role ?? null
    return (
        <MembershipRoleContext.Provider value={role}>
            {children}
        </MembershipRoleContext.Provider>
    )
}

export function useMembershipRole(): SessionRole | null {
    const role = useContext(MembershipRoleContext)
    if (role === undefined) {
        throw new Error(
            'useMembershipRole must be used inside a MembershipRoleProvider'
        )
    }
    return role
}

export function OwnerOnly({ children }: { children: ReactNode }) {
    return useMembershipRole() === 'owner' ? <>{children}</> : null
}

export function useLastKnownRole(): SessionRole | null {
    const role = useMembershipRole()
    const [known, setKnown] = useState(role)
    useEffect(() => {
        if (role !== null) setKnown(role)
    }, [role])
    return role ?? known
}
