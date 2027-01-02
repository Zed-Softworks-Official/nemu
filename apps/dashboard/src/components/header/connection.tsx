'use client'

import { connectionCopy, useController } from '@nemu/controller'
import type { ConnectionMode } from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { cn } from '@nemu/ui/lib/utils'
import {
    HouseIcon,
    LoaderCircleIcon,
    type LucideIcon,
    ServerOffIcon,
    WifiIcon,
} from 'lucide-react'

const CONNECTION: Record<
    ConnectionMode,
    { icon: LucideIcon; variant: 'soft' | 'outline' | 'warning-soft' }
> = {
    lan: { icon: HouseIcon, variant: 'soft' },
    relay: { icon: WifiIcon, variant: 'outline' },
    probing: { icon: LoaderCircleIcon, variant: 'outline' },
    offline: { icon: ServerOffIcon, variant: 'warning-soft' },
}

export function ConnectionIcon({ mode }: { mode: ConnectionMode }) {
    const { icon: Icon } = CONNECTION[mode]
    return (
        <Icon
            aria-hidden
            className={cn('size-4', mode === 'probing' && 'animate-spin')}
        />
    )
}

export function ConnectionBadge() {
    const { mode } = useController().status
    return (
        <Badge variant={CONNECTION[mode].variant}>
            <ConnectionIcon mode={mode} />
            {connectionCopy[mode].label}
        </Badge>
    )
}
