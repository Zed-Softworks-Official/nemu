'use client'

import {
    CONTROLLER_UNREACHABLE,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import { Button } from '@nemu/ui/components/button'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import {
    LockIcon,
    type LucideIcon,
    RefreshCwIcon,
    ServerOffIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'

export function TryAgain({ onClick }: { onClick: () => unknown }) {
    const [retrying, setRetrying] = useState(false)

    async function retry() {
        setRetrying(true)
        try {
            await onClick()
        } finally {
            setRetrying(false)
        }
    }

    return (
        <Button
            busy={retrying}
            disabled={retrying}
            onClick={() => void retry()}
            size="sm"
            type="button"
            variant="outline"
        >
            <RefreshCwIcon data-icon="inline-start" />
            {retrying ? 'Trying again…' : 'Try again'}
        </Button>
    )
}

export function EmptyState({
    icon: Icon,
    title,
    description,
    failed = false,
    action,
}: {
    icon: LucideIcon
    title: string
    description?: ReactNode
    failed?: boolean
    action?: ReactNode
}) {
    return (
        <Empty className="border" failed={failed}>
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <Icon />
                </EmptyMedia>
                <EmptyTitle>{title}</EmptyTitle>
                {description ? (
                    <EmptyDescription>{description}</EmptyDescription>
                ) : null}
            </EmptyHeader>
            {action ? <EmptyContent>{action}</EmptyContent> : null}
        </Empty>
    )
}

export function LoadFailed({
    title,
    error,
    onRetry,
}: {
    title: string
    error: string
    onRetry: () => unknown
}) {
    return (
        <EmptyState
            action={<TryAgain onClick={onRetry} />}
            description={error}
            failed
            icon={TriangleAlertIcon}
            title={title}
        />
    )
}

export function OwnersOnly({
    title,
    description,
}: {
    title: string
    description: string
}) {
    return (
        <EmptyState description={description} icon={LockIcon} title={title} />
    )
}

export function UnreachableNotice({
    description,
    children,
}: {
    description: ReactNode
    children?: ReactNode
}) {
    const { reprobe } = useController()
    return (
        <Notice
            action={<TryAgain onClick={reprobe} />}
            description={description}
            icon={ServerOffIcon}
            title={CONTROLLER_UNREACHABLE}
            tone="warning"
        >
            {children}
        </Notice>
    )
}

export function UnreachableEmpty({ what }: { what: string }) {
    const { reprobe } = useController()
    return (
        <EmptyState
            action={<TryAgain onClick={reprobe} />}
            description={unreachableDetail.nothingLoaded(what)}
            icon={ServerOffIcon}
            title={CONTROLLER_UNREACHABLE}
        />
    )
}
