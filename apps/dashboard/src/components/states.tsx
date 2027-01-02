'use client'

import {
    unreachableCopy,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import { canStartTrial } from '@nemu/controller/plans'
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
    CloudOffIcon,
    LockIcon,
    type LucideIcon,
    RefreshCwIcon,
    ServerOffIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { type ReactNode, useState } from 'react'
import { usePlansRead } from './plan/plans-context'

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

function useUnreachable(detail: string) {
    const { reprobe, status } = useController()
    const plans = usePlansRead()
    const needsPlan = status.mode === 'planRequired'
    const offersTrial =
        plans?.state === 'loaded' && canStartTrial(plans.home, plans.overview)
    return {
        ...unreachableCopy(status.mode, detail),
        icon: needsPlan ? CloudOffIcon : ServerOffIcon,
        action: (
            <div className="flex flex-wrap gap-2">
                <TryAgain onClick={reprobe} />
                {needsPlan ? (
                    <Button asChild size="sm" variant="outline">
                        <Link href="/plan">
                            {offersTrial ? 'Start a Trial' : 'See Plans'}
                        </Link>
                    </Button>
                ) : null}
            </div>
        ),
    }
}

export function UnreachableNotice({
    description,
    children,
}: {
    description: string
    children?: ReactNode
}) {
    return (
        <Notice {...useUnreachable(description)} tone="warning">
            {children}
        </Notice>
    )
}

export function UnreachableEmpty({ what }: { what: string }) {
    return (
        <EmptyState
            {...useUnreachable(unreachableDetail.nothingLoaded(what))}
        />
    )
}
