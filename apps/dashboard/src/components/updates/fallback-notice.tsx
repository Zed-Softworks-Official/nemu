'use client'

import { useControllerSession } from '@nemu/controller'
import {
    osFallBackReasonCopy,
    osUpdateResultCopy,
} from '@nemu/controller/update-copy'
import { type FellBack, useUpdates } from '@nemu/controller/updates'
import { Button } from '@nemu/ui/components/button'
import { TriangleAlertIcon, XIcon } from 'lucide-react'
import { usePathname } from 'next/navigation'

export function FallbackBanner() {
    const { fallback, dismissFallback } = useUpdates()
    const isOwner = useControllerSession()?.role === 'owner'
    const pathname = usePathname()
    if (!isOwner || !fallback || pathname === '/settings') return null
    return <FallbackNotice onDismiss={dismissFallback} result={fallback} />
}

export function FallbackNotice({
    result,
    onDismiss,
}: {
    result: FellBack
    onDismiss: () => void
}) {
    return (
        <div
            aria-label="Last OS update"
            className="flex items-start gap-3 rounded-sm border border-destructive/20 bg-destructive/5 p-4 text-sm"
            role="alert"
        >
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1 space-y-2">
                <p>{osUpdateResultCopy(result)}</p>
                {result.reason ? (
                    <details className="text-muted-foreground">
                        <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
                            Details
                        </summary>
                        <p className="mt-1">
                            {osFallBackReasonCopy(result.reason)}
                        </p>
                    </details>
                ) : null}
            </div>
            <Button
                aria-label="Dismiss"
                className="-my-1.5 -mr-1.5"
                onClick={onDismiss}
                size="icon-sm"
                variant="ghost"
            >
                <XIcon />
            </Button>
        </div>
    )
}
