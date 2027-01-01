'use client'

import {
    attentionBannerText,
    attentionItemKey,
    dismissAutomationNoticeConfirmation,
    useAutomationAttention,
    webAttentionDismissalStore,
} from '@nemu/controller'
import type { AttentionItem } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { ClockAlertIcon } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { ConfirmButton } from '~/components/confirm-button'

export function AutomationBanners() {
    const [store] = useState(webAttentionDismissalStore)
    const { items, timezone, dismiss } = useAutomationAttention(store)
    if (items.length === 0) return null
    return (
        <div className="flex flex-col gap-3">
            {items.map((item) => (
                <Banner
                    item={item}
                    key={attentionItemKey(item) ?? item.kind}
                    onDismiss={() => dismiss(item)}
                    timezone={timezone}
                />
            ))}
        </div>
    )
}

function Banner({
    item,
    timezone,
    onDismiss,
}: {
    item: AttentionItem
    timezone: string | null
    onDismiss: () => void
}) {
    const { title, detail } = attentionBannerText(item, timezone)
    const automationId = 'automationId' in item ? item.automationId : null
    return (
        <Notice
            action={
                automationId ? (
                    <>
                        <Button asChild size="sm" variant="outline">
                            <Link href={`/automations/${automationId}`}>
                                View Automation
                            </Link>
                        </Button>
                        <ConfirmButton
                            actionVariant="default"
                            aria-label={`Dismiss: ${title}`}
                            confirmation={dismissAutomationNoticeConfirmation(
                                title,
                                'browser'
                            )}
                            onConfirm={onDismiss}
                            variant="ghost"
                        >
                            Dismiss
                        </ConfirmButton>
                    </>
                ) : undefined
            }
            aria-label={title}
            description={detail}
            icon={item.kind === 'schedulesPaused' ? ClockAlertIcon : undefined}
            title={title}
            tone="warning"
        />
    )
}
