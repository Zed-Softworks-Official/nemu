'use client'

import { useAuth } from '@clerk/nextjs'
import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import {
    collectChannelHandoff,
    createChannelHandoffOffer,
    setRememberedControllerId,
    useController,
} from '@nemu/controller'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'

import { HomeNotOnCanary } from '~/components/canary-homes'
import { HandoffFallback, HandoffProgress } from '~/components/handoff-status'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import {
    approveUrl,
    type HandoffFailure,
    type HandoffLocation,
    PENDING_HANDOFF_MS,
    takeHandoffLocation,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'
import { navigateAway } from '~/lib/navigate-away'

type Phase =
    | { kind: 'working'; message: string }
    | { kind: 'failed'; failed: HandoffFailure }
    | { kind: 'notOnCanary'; path: string }

/**
 * The new dashboard's side of a Channel handoff (ADR-0046). Opened with a
 * Home and a path: it opens the path if this browser already has access,
 * otherwise makes keys and sends their offer to the other dashboard. Opened
 * again with that dashboard's grant, it keeps the grant with the keys and
 * opens the path. The Canary dashboard starts one only for a Home the
 * Canary Convex lists; a switch from the Stable dashboard's own list of
 * Homes pairs on the Home network instead.
 */
export default function HandoffPage() {
    const router = useRouter()
    const { reprobe } = useController()
    const { getToken } = useAuth()
    const [phase, setPhase] = useState<Phase>({
        kind: 'working',
        message: 'Opening your Home…',
    })
    const getTokenRef = useRef(getToken)
    getTokenRef.current = getToken
    const { isAuthenticated } = useConvexAuth()
    const canaryHomes = useQuery(
        api.controllers.listMine,
        DASHBOARD_CHANNEL === 'canary' && isAuthenticated ? {} : 'skip'
    )
    const canaryHomesRef = useRef(canaryHomes)
    canaryHomesRef.current = canaryHomes
    const homesKnown =
        DASHBOARD_CHANNEL === 'stable' || canaryHomes !== undefined
    const ran = useRef(false)

    useEffect(() => {
        if (ran.current || !homesKnown) return
        ran.current = true
        const location = takeHandoffLocation()
        // The offer or grant was for this page only.
        window.history.replaceState(
            null,
            '',
            `${window.location.pathname}${window.location.search}`
        )
        if (!location) {
            setPhase({ kind: 'failed', failed: 'broken' })
            return
        }
        if (location.failed) {
            void dashboardKeyStore.discardPending(location.controllerId)
            setPhase({ kind: 'failed', failed: location.failed })
            return
        }

        // The Home's page shows whether it is still connecting.
        const open = () => {
            setRememberedControllerId(location.controllerId)
            void reprobe()
            router.replace(location.path)
        }

        const collect = async (
            grant: NonNullable<HandoffLocation['grant']>
        ) => {
            setPhase({ kind: 'working', message: 'Pairing this dashboard…' })
            const keys = await dashboardKeyStore.loadPending(
                location.controllerId
            )
            if (!keys) {
                setPhase({ kind: 'failed', failed: 'expired' })
                return
            }
            try {
                await collectChannelHandoff({
                    controllerId: location.controllerId,
                    keys,
                    keyStore: dashboardKeyStore,
                    grant,
                })
            } catch {
                await dashboardKeyStore.discardPending(location.controllerId)
                setPhase({ kind: 'failed', failed: 'refused' })
                return
            }
            open()
        }

        const start = async () => {
            if (
                DASHBOARD_CHANNEL === 'canary' &&
                !canaryHomesRef.current?.some(
                    (home) => home.controllerId === location.controllerId
                )
            ) {
                setPhase({ kind: 'notOnCanary', path: location.path })
                return
            }
            if (await dashboardKeyStore.load(location.controllerId)) {
                open()
                return
            }
            // Only a Canary Home could be paired through the Canary
            // dashboard, and the Stable dashboard can't tell one apart
            // before it is paired.
            if (location.switching && DASHBOARD_CHANNEL === 'stable') {
                router.replace('/setup')
                return
            }
            setPhase({
                kind: 'working',
                message: 'Asking your other dashboard to pair this one…',
            })
            let keys: Awaited<ReturnType<typeof dashboardKeyStore.generate>>
            try {
                keys = await dashboardKeyStore.generate()
            } catch {
                setPhase({ kind: 'failed', failed: 'unsupported' })
                return
            }
            await dashboardKeyStore.keepPending(
                location.controllerId,
                keys,
                Date.now() + PENDING_HANDOFF_MS
            )
            const offer = await createChannelHandoffOffer({
                dashboard: DASHBOARD_CHANNEL,
                keys,
                getToken: (options) => getTokenRef.current(options),
            })
            navigateAway(
                approveUrl(location.controllerId, location.path, offer)
            )
        }

        const run = location.grant ? collect(location.grant) : start()
        run.catch(() => setPhase({ kind: 'failed', failed: 'refused' }))
    }, [homesKnown, reprobe, router])

    switch (phase.kind) {
        case 'working':
            return <HandoffProgress>{phase.message}</HandoffProgress>
        case 'failed':
            return <HandoffFallback failed={phase.failed} />
        case 'notOnCanary':
            return <HomeNotOnCanary path={phase.path} />
    }
}
