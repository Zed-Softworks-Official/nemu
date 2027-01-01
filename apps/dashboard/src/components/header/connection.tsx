'use client'

import { useController } from '@nemu/controller'
import type { ConnectionStatus } from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { House, LoaderCircleIcon, ServerOffIcon, WifiIcon } from 'lucide-react'
import { useMemo } from 'react'

type ConnectionData = {
    status: ConnectionStatus
    icon: React.ReactNode
    variant: 'soft' | 'outline' | 'warning-soft'
}

export function ConnectionBadge() {
    const { status } = useController()

    const connectionData = useMemo<ConnectionData>(() => {
        switch (status.mode) {
            case 'lan':
                return {
                    status,
                    icon: <House className="size-4" />,
                    variant: 'soft',
                }
            case 'relay':
                return {
                    status,
                    icon: <WifiIcon className="size-4" />,
                    variant: 'outline',
                }
            case 'probing':
                return {
                    status,
                    icon: <LoaderCircleIcon className="size-4 animate-spin" />,
                    variant: 'outline',
                }
            case 'offline':
                return {
                    status,
                    icon: <ServerOffIcon className="size-4" />,
                    variant: 'warning-soft',
                }
        }
    }, [status])

    return (
        <Badge variant={connectionData.variant}>
            {connectionData.icon}
            {connectionData.status.label}
        </Badge>
    )
}
