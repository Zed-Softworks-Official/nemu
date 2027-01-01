'use client'

import { useControllerSession } from '@nemu/controller'
import {
    osFallBackReasonCopy,
    osUpdateResultCopy,
} from '@nemu/controller/update-copy'
import { type FellBack, useUpdates } from '@nemu/controller/updates'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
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
        <Notice
            action={
                <AlertDialog>
                    <AlertDialogTrigger asChild>
                        <Button size="sm" variant="outline">
                            Dismiss
                        </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                        <AlertDialogHeader>
                            <AlertDialogTitle>
                                Dismiss this notice?
                            </AlertDialogTitle>
                            <AlertDialogDescription>
                                This notice won’t come back on this browser.
                            </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction onClick={onDismiss}>
                                Dismiss
                            </AlertDialogAction>
                        </AlertDialogFooter>
                    </AlertDialogContent>
                </AlertDialog>
            }
            aria-label="Last OS update"
            description={osUpdateResultCopy(result)}
            title="Last OS update"
            tone="warning"
        >
            {result.reason ? (
                <details className="mt-2 text-muted-foreground text-sm">
                    <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring">
                        Details
                    </summary>
                    <p className="mt-1">
                        {osFallBackReasonCopy(result.reason)}
                    </p>
                </details>
            ) : null}
        </Notice>
    )
}
