'use client'

import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import {
    type ChannelHandoffOffer,
    setRememberedControllerId,
    useController,
} from '@nemu/controller'
import { ApiError } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { useEffect, useRef, useState } from 'react'

import { HandoffFallback, HandoffProgress } from '~/components/handoff-status'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import {
    type HandoffFailure,
    otherDashboardHost,
    returnUrl,
    takeHandoffLocation,
    takeStartedHandoff,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'
import { navigateAway } from '~/lib/navigate-away'

const CONNECT_TIMEOUT_MS = 20_000

type Approval = {
    controllerId: string
    path: string
    offer: ChannelHandoffOffer
    /** This tab started the handoff, or the person said to pair. */
    confirmed: boolean
}

/** Why approving failed: Core refused, or the request never got an answer. */
function approvalFailure(error: unknown): HandoffFailure {
    return error instanceof ApiError && error.status !== undefined
        ? 'refused'
        : 'unreachable'
}

/**
 * The paired dashboard's side of a Channel handoff (ADR-0046): approves the
 * other dashboard's offer for this browser's Membership, on a Local link or
 * over the Relay, and sends the grant back. The grant only ever goes to the
 * other dashboard this build names, never to a URL from the request. It
 * approves at once only a handoff this tab started; any other offer, which
 * anyone holding the Account's session could build, waits for the person
 * to say Pair.
 */
export default function ApproveHandoffPage() {
    const { status, reprobe, approveChannelHandoff } = useController()
    const { isAuthenticated } = useConvexAuth()
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const [approval, setApproval] = useState<Approval | null>(null)
    const [broken, setBroken] = useState(false)
    const ran = useRef(false)
    const approved = useRef(false)

    useEffect(() => {
        if (ran.current) return
        ran.current = true
        const location = takeHandoffLocation()
        if (location?.kind !== 'offer') {
            setBroken(true)
            return
        }
        const { controllerId, path, offer } = location
        const confirmed = takeStartedHandoff(controllerId)
        if (offer.dashboard === DASHBOARD_CHANNEL) {
            navigateAway(returnUrl(controllerId, path, { failed: 'refused' }))
            return
        }
        void (async () => {
            if (!(await dashboardKeyStore.load(controllerId))) {
                navigateAway(
                    returnUrl(controllerId, path, { failed: 'unpaired' })
                )
                return
            }
            setRememberedControllerId(controllerId)
            await reprobe()
            setApproval({ controllerId, path, offer, confirmed })
        })()
    }, [reprobe])

    const connected = status.mode === 'lan' || status.mode === 'relay'

    useEffect(() => {
        if (!approval?.confirmed || !connected || approved.current) return
        approved.current = true
        const { controllerId, path, offer } = approval
        approveChannelHandoff(offer).then(
            (grant) => navigateAway(returnUrl(controllerId, path, { grant })),
            (error: unknown) =>
                navigateAway(
                    returnUrl(controllerId, path, {
                        failed: approvalFailure(error),
                    })
                )
        )
    }, [approval, connected, approveChannelHandoff])

    useEffect(() => {
        if (!approval?.confirmed || connected) return
        const timedOut = window.setTimeout(() => {
            if (approved.current) return
            approved.current = true
            navigateAway(
                returnUrl(approval.controllerId, approval.path, {
                    failed: 'unreachable',
                })
            )
        }, CONNECT_TIMEOUT_MS)
        return () => window.clearTimeout(timedOut)
    }, [approval, connected])

    if (broken) return <HandoffFallback failed="broken" />
    if (approval && !approval.confirmed) {
        const home =
            homes?.find(
                (listed) => listed.controllerId === approval.controllerId
            )?.name ?? 'your Home'
        return (
            <div className="space-y-6 text-center">
                <div className="space-y-2">
                    <h1 className="font-bold text-2xl tracking-tight">
                        Pair {otherDashboardHost()} with {home}?
                    </h1>
                    <p className="text-muted-foreground text-sm">
                        It gets the same access to this Home as this dashboard.
                        Pair only if you just opened it yourself.
                    </p>
                </div>
                <div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
                    <Button
                        onClick={() =>
                            setApproval({ ...approval, confirmed: true })
                        }
                    >
                        Pair
                    </Button>
                    <Button
                        onClick={() =>
                            navigateAway(
                                returnUrl(
                                    approval.controllerId,
                                    approval.path,
                                    {
                                        failed: 'refused',
                                    }
                                )
                            )
                        }
                        variant="outline"
                    >
                        Cancel
                    </Button>
                </div>
            </div>
        )
    }
    return (
        <HandoffProgress>
            Pairing your other dashboard with your Home…
        </HandoffProgress>
    )
}
