'use client'

import { useController } from '@nemu/controller'
import { useEffect, useRef } from 'react'

import {
    currentPath,
    handOffToOtherDashboard,
    rememberStayRequest,
    stayRequested,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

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
                handOffToOtherDashboard(identity.controllerId, currentPath())
            },
            () => {
                checked.current = false
            }
        )
    }, [connected, getSystemStatus])

    return props.children
}
