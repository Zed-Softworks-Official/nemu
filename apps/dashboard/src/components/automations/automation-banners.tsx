'use client'

import {
    attentionBannerText,
    attentionItemKey,
    useAutomationAttention,
    webAttentionDismissalStore,
} from '@nemu/controller'
import type { AttentionItem } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { ClockAlertIcon, TriangleAlertIcon, XIcon } from 'lucide-react'
import Link from 'next/link'
import { useId, useState } from 'react'

/**
 * Home-wide banners for Automations that went wrong (NEM-422): failed or
 * skipped runs, Automations needing attention, and, for Owners, schedules
 * paused by an untrustworthy clock. Hidden on a Controller without
 * Automations.
 */
export function AutomationBanners() {
    const [store] = useState(webAttentionDismissalStore)
    const { items, timezone, dismiss } = useAutomationAttention(store)
    if (items.length === 0) return null
    return (
        <div className="mb-5 flex flex-col gap-3">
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
    const titleId = useId()
    const { title, detail } = attentionBannerText(item, timezone)
    const automationId = 'automationId' in item ? item.automationId : null
    const Icon =
        item.kind === 'schedulesPaused' ? ClockAlertIcon : TriangleAlertIcon
    return (
        <div
            aria-labelledby={titleId}
            className="flex flex-col gap-3 rounded-sm border border-destructive/20 bg-destructive/5 p-4 sm:flex-row sm:items-center"
            role="alert"
        >
            <Icon className="size-5 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1">
                <p className="font-medium text-sm" id={titleId}>
                    {title}
                </p>
                <p className="text-muted-foreground text-sm">{detail}</p>
            </div>
            {automationId ? (
                <div className="flex items-center gap-2">
                    <Button asChild size="sm" variant="outline">
                        <Link href={`/automations/${automationId}`}>
                            View Automation
                        </Link>
                    </Button>
                    <Button
                        aria-label={`Dismiss: ${title}`}
                        onClick={onDismiss}
                        size="icon-sm"
                        variant="ghost"
                    >
                        <XIcon />
                    </Button>
                </div>
            ) : null}
        </div>
    )
}
