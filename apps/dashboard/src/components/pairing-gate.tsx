'use client'

import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import { getRememberedControllerId, useController } from '@nemu/controller'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'

import { dashboardKeyStore } from '~/lib/access-client-keys'
import {
    currentPath,
    ownHandoffPath,
    stayRequested,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

const PAIRING_CHECK_TIMEOUT_MS = 15_000

/**
 * Lets the dashboard open only for a browser that holds Access Client keys
 * for its Home. Every other browser pairs on the home network in the setup
 * wizard: a new browser, an invitee, and one that only holds a bearer token
 * from before Access Client keys. A browser the Controller revoked, or whose
 * keys are gone, goes back to setup with the reason.
 *
 * The Canary dashboard first tries a Channel handoff through the Stable
 * dashboard (ADR-0046) for a Home it has no keys for, unless `?stay=1`.
 */
export function PairingGate(props: { children: React.ReactNode }) {
    const router = useRouter()
    const { isAuthenticated, isLoading: authLoading } = useConvexAuth()
    // The Account's Homes, from the Controller's signed Membership routing
    // projections (NEM-135).
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const { pairingLoss } = useController()
    const [hasKeys, setHasKeys] = useState<boolean | null>(null)

    useEffect(() => {
        const controllerId = getRememberedControllerId()
        if (!controllerId) {
            setHasKeys(false)
            return
        }
        let live = true
        dashboardKeyStore.load(controllerId).then(
            (record) => {
                if (live) setHasKeys(record !== null)
            },
            () => {
                if (live) setHasKeys(false)
            }
        )
        return () => {
            live = false
        }
    }, [])

    const isUnresolved =
        authLoading ||
        hasKeys === null ||
        (isAuthenticated && homes === undefined)

    useEffect(() => {
        if (!pairingLoss) return
        router.replace(`/setup?pairAgain=${pairingLoss.reason}`)
    }, [pairingLoss, router])

    useEffect(() => {
        if (authLoading || !isAuthenticated || pairingLoss) return
        if (hasKeys === null || homes === undefined) return
        if (hasKeys && homes.length > 0) return
        const remembered = getRememberedControllerId()
        const home =
            homes.find((listed) => listed.controllerId === remembered) ??
            homes[0]
        if (DASHBOARD_CHANNEL === 'canary' && home && !stayRequested()) {
            router.replace(ownHandoffPath(home.controllerId, currentPath()))
            return
        }
        router.replace('/setup')
    }, [authLoading, hasKeys, isAuthenticated, pairingLoss, homes, router])

    useEffect(() => {
        if (!isUnresolved) return
        const timedOut = window.setTimeout(() => {
            router.replace('/no-homes')
        }, PAIRING_CHECK_TIMEOUT_MS)
        return () => {
            window.clearTimeout(timedOut)
        }
    }, [isUnresolved, router])

    if (isUnresolved) {
        return (
            <div className="flex min-h-svh items-center justify-center text-muted-foreground text-sm">
                Checking controller pairing…
            </div>
        )
    }

    if (!isAuthenticated) {
        return (
            <div className="flex min-h-svh items-center justify-center text-muted-foreground text-sm">
                Signing in…
            </div>
        )
    }

    if (pairingLoss || !hasKeys || homes === undefined || homes.length === 0) {
        return (
            <div className="flex min-h-svh items-center justify-center text-muted-foreground text-sm">
                Redirecting to setup…
            </div>
        )
    }

    return props.children
}
