import { useControllerSession } from '@nemu/controller'
import type { SessionRole } from '@nemu/protocol'
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useState,
} from 'react'

/** `undefined` means no provider; `null` means the role is unknown. */
const MembershipRoleContext = createContext<SessionRole | null | undefined>(
    undefined
)

/**
 * This session's Membership role for everything below it (NEM-86), from the
 * session read the Controller provider shares with every screen (NEM-430).
 * It is read again whenever the transport changes, so a reconnect picks up a
 * role changed on the Controller.
 */
export function MembershipRoleProvider({ children }: { children: ReactNode }) {
    const role = useControllerSession()?.role ?? null
    return (
        <MembershipRoleContext.Provider value={role}>
            {children}
        </MembershipRoleContext.Provider>
    )
}

/**
 * This session's Membership role, or `null` while unknown: offline, still
 * reading, or refused.
 *
 * Use it only to decide what to show. The Controller still enforces every
 * permission, and an unknown role hides Owner-only parts.
 */
export function useMembershipRole(): SessionRole | null {
    const role = useContext(MembershipRoleContext)
    if (role === undefined) {
        throw new Error(
            'useMembershipRole must be used inside a MembershipRoleProvider'
        )
    }
    return role
}

/**
 * Renders `children` only for an Owner. Nothing shows while the role is
 * unknown, so Owner-only parts never flash for a Member.
 */
export function OwnerOnly({ children }: { children: ReactNode }) {
    return useMembershipRole() === 'owner' ? <>{children}</> : null
}

/**
 * The role last reported in this session, kept while the Controller is
 * unreachable so Owner actions stay in place, disabled, instead of vanishing.
 */
export function useLastKnownRole(): SessionRole | null {
    const role = useMembershipRole()
    const [known, setKnown] = useState(role)
    useEffect(() => {
        if (role !== null) setKnown(role)
    }, [role])
    return role ?? known
}
