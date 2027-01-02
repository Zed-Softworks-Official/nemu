import {
    CONTROLLER_UNREACHABLE,
    connectionCopy,
    NOTHING_QUEUED,
    STALE_CONTROLS,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import type { ConnectionMode } from '@nemu/protocol'
import { Notice } from '@nemu/ui/components/notice'
import { type LucideIcon, ServerOffIcon, TriangleAlertIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { EmptyState, TryAgain } from '../states'

export function isConnected({ mode }: { mode: ConnectionMode }): boolean {
    return mode === 'lan' || mode === 'relay'
}

export function asError(cause: unknown): Error {
    return cause instanceof Error ? cause : new Error(String(cause))
}

export function LastKnownNotice({
    failure,
    onRefresh,
}: {
    failure: string | null
    onRefresh: () => Promise<unknown>
}) {
    const { reprobe, status } = useController()
    if (status.mode === 'probing') {
        return (
            <Notice
                busy
                description={`${connectionCopy.probing.detail} ${STALE_CONTROLS}`}
                title={connectionCopy.probing.label}
            />
        )
    }
    if (status.mode === 'offline') {
        return (
            <Notice
                action={<TryAgain onClick={reprobe} />}
                description={unreachableDetail.controls}
                icon={ServerOffIcon}
                title={CONTROLLER_UNREACHABLE}
                tone="warning"
            />
        )
    }
    if (failure === null) return null
    return (
        <Notice
            action={<TryAgain onClick={onRefresh} />}
            description={STALE_CONTROLS}
            title={failure}
            tone="destructive"
        />
    )
}

export function DisconnectedNotice({ className }: { className?: string }) {
    const { status } = useController()
    if (isConnected(status)) return null
    return (
        <Notice
            className={className}
            description={NOTHING_QUEUED}
            icon={ServerOffIcon}
            title={CONTROLLER_UNREACHABLE}
            tone="warning"
        />
    )
}

export function StateCard({
    icon = TriangleAlertIcon,
    title,
    description,
    failed = false,
    children,
}: {
    icon?: LucideIcon
    title: string
    description: string
    failed?: boolean
    children?: ReactNode
}) {
    return (
        <EmptyState
            action={children}
            description={description}
            failed={failed}
            icon={icon}
            title={title}
        />
    )
}

export function UnreachableCard({ what }: { what: string }) {
    const { reprobe } = useController()
    return (
        <StateCard
            description={unreachableDetail.nothingLoaded(what)}
            icon={ServerOffIcon}
            title={CONTROLLER_UNREACHABLE}
        >
            <TryAgain onClick={reprobe} />
        </StateCard>
    )
}
