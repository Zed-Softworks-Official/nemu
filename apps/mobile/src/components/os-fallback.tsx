import { dismissNoticeConfirmation } from '@nemu/controller'
import {
    osFallBackReasonCopy,
    osUpdateResultCopy,
} from '@nemu/controller/update-copy'
import { useUpdates } from '@nemu/controller/updates'
import { useState } from 'react'

import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'

const CONFIRMATION = dismissNoticeConfirmation('phone')

export function OsFallback() {
    const { fallback, dismissFallback } = useUpdates()
    const [open, setOpen] = useState(false)
    const [confirming, setConfirming] = useState(false)
    if (!fallback) return null
    if (confirming) {
        return (
            <Notice
                description={CONFIRMATION.body}
                title={CONFIRMATION.title}
                tone="warning"
            >
                <Button
                    onPress={dismissFallback}
                    title={CONFIRMATION.action}
                    variant="outline"
                />
                <Button
                    onPress={() => setConfirming(false)}
                    title="Cancel"
                    variant="ghost"
                />
            </Notice>
        )
    }
    return (
        <Notice
            description={osUpdateResultCopy(fallback)}
            title="Last OS update"
            tone="warning"
        >
            {open && fallback.reason ? (
                <Text className="w-full text-muted-foreground text-sm leading-relaxed">
                    {osFallBackReasonCopy(fallback.reason)}
                </Text>
            ) : null}
            <Button
                onPress={() => setConfirming(true)}
                title="Dismiss"
                variant="outline"
            />
            {fallback.reason ? (
                <Button
                    accessibilityState={{ expanded: open }}
                    onPress={() => setOpen(!open)}
                    title={open ? 'Hide details' : 'Details'}
                    variant="ghost"
                />
            ) : null}
        </Notice>
    )
}
