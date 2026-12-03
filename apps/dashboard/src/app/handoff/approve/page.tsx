'use client'

import {
    type ChannelHandoffOffer,
    setRememberedControllerId,
    useController,
} from '@nemu/controller'
import { useEffect, useRef, useState } from 'react'

import { HandoffProgress } from '~/components/handoff-status'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import { readHandoffLocation, returnUrl } from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'
import { navigateAway } from '~/lib/navigate-away'

const CONNECT_TIMEOUT_MS = 20_000

type Approval = {
    controllerId: string
    path: string
    offer: ChannelHandoffOffer
}

/**
 * The paired dashboard's side of a Channel handoff (ADR-0046): approves the
 * other dashboard's offer for this browser's Membership, on a Local link or
 * over the Relay, and sends the grant back. The grant only ever goes to the
 * other dashboard this build names, never to a URL from the request.
 */
export default function ApproveHandoffPage() {
    const { status, reprobe, approveChannelHandoff } = useController()
    const [approval, setApproval] = useState<Approval | null>(null)
    const [invalid, setInvalid] = useState(false)
    const ran = useRef(false)
    const approved = useRef(false)

    useEffect(() => {
        if (ran.current) return
        ran.current = true
        const location = readHandoffLocation(window.location.href)
        window.history.replaceState(
            null,
            '',
            `${window.location.pathname}${window.location.search}`
        )
        if (!location) {
            setInvalid(true)
            return
        }
        const { controllerId, path, offer } = location
        if (!offer || offer.dashboard === DASHBOARD_CHANNEL) {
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
            setApproval({ controllerId, path, offer })
        })()
    }, [reprobe])

    const connected = status.mode === 'lan' || status.mode === 'relay'

    useEffect(() => {
        if (!approval || !connected || approved.current) return
        approved.current = true
        const { controllerId, path, offer } = approval
        approveChannelHandoff(offer).then(
            (grant) => navigateAway(returnUrl(controllerId, path, { grant })),
            () =>
                navigateAway(
                    returnUrl(controllerId, path, { failed: 'refused' })
                )
        )
    }, [approval, connected, approveChannelHandoff])

    useEffect(() => {
        if (!approval || connected) return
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

    return (
        <HandoffProgress>
            {invalid
                ? 'There is nothing to pair here.'
                : 'Pairing your other dashboard with your Home…'}
        </HandoffProgress>
    )
}
