'use client'

import { connectionCopy, useController } from '@nemu/controller'
import { type ConnectionMode, PLAN_CATALOG } from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { cn } from '@nemu/ui/lib/utils'
import {
    CloudOffIcon,
    HouseIcon,
    LoaderCircleIcon,
    type LucideIcon,
    ServerOffIcon,
    WifiIcon,
} from 'lucide-react'
import Link from 'next/link'

const CONNECTION: Record<
    ConnectionMode,
    { icon: LucideIcon; variant: 'soft' | 'outline' | 'warning-soft' }
> = {
    lan: { icon: HouseIcon, variant: 'soft' },
    relay: { icon: WifiIcon, variant: 'outline' },
    probing: { icon: LoaderCircleIcon, variant: 'outline' },
    offline: { icon: ServerOffIcon, variant: 'warning-soft' },
    planRequired: { icon: CloudOffIcon, variant: 'warning-soft' },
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
    const { label } = connectionCopy[mode]
    const { variant } = CONNECTION[mode]
    if (mode === 'planRequired') {
        return (
            <Badge asChild variant={variant}>
                <Link aria-label={label} href="/plan">
                    <ConnectionIcon mode={mode} />
                    <span className="max-sm:hidden">{label}</span>
                    <span className="sm:hidden">
                        Needs a {PLAN_CATALOG.supporter.name} Plan
                    </span>
                </Link>
            </Badge>
        )
    }
    return (
        <Badge variant={variant}>
            <ConnectionIcon mode={mode} />
            {label}
        </Badge>
    )
}
