'use client'

import { useController } from '@nemu/controller'
import { useEffect, useRef } from 'react'

import {
    currentPath,
    otherDashboardHandoffUrl,
    rememberStayRequest,
    stayRequested,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'
import { navigateAway } from '~/lib/navigate-away'

/**
 * Sends a Home on the other Release channel to that channel's dashboard,
 * at the same path, by a Channel handoff (ADR-0046). It trusts only the
 * channel the Controller reports in System status, and stays for a visit
 * opened with `?stay=1`.
 */
export function ChannelRedirect(props: { children: React.ReactNode }) {
    const { status, getSystemStatus } = useController()
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const checked = useRef(false)

    useEffect(() => {
        rememberStayRequest()
        if (!connected || checked.current) return
        checked.current = true
        if (stayRequested()) return
        getSystemStatus().then(
            ({ identity }) => {
                const channel = identity.releaseChannel
                if (!channel || channel === DASHBOARD_CHANNEL) return
                navigateAway(
                    otherDashboardHandoffUrl(
                        identity.controllerId,
                        currentPath()
                    )
                )
            },
            () => {
                checked.current = false
            }
        )
    }, [connected, getSystemStatus])

    return props.children
}
