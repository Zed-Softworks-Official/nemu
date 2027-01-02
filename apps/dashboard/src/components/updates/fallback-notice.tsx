'use client'

import { dismissNoticeConfirmation } from '@nemu/controller'
import {
    osFallBackReasonCopy,
    osUpdateResultCopy,
} from '@nemu/controller/update-copy'
import { type FellBack, useUpdates } from '@nemu/controller/updates'
import { Notice } from '@nemu/ui/components/notice'
import { ConfirmButton } from '~/components/confirm-button'
import { useSettingsSection } from '~/lib/settings-sections'
import { useLastKnownSession } from '~/lib/use-last-known'

export function FallbackBanner() {
    const { fallback, dismissFallback } = useUpdates()
    const isOwner = useLastKnownSession()?.role === 'owner'
    const section = useSettingsSection()
    if (!isOwner || !fallback || section === 'updates') return null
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
                <ConfirmButton
                    actionVariant="default"
                    confirmation={dismissNoticeConfirmation('browser')}
                    onConfirm={onDismiss}
                    variant="outline"
                >
                    Dismiss
                </ConfirmButton>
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
