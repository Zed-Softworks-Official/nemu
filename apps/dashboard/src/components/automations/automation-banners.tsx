'use client'

import {
    attentionItemKey,
    useAutomationAttention,
    webAttentionDismissalStore,
} from '@nemu/controller'
import type { AttentionItem } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { ClockAlertIcon, TriangleAlertIcon, XIcon } from 'lucide-react'
import Link from 'next/link'
import { useId, useState } from 'react'
import { needsAttentionText, skipReasonText } from './automation-text'

/**
 * Home-wide banners for Automations that went wrong (NEM-422): failed or
 * skipped runs, Automations needing attention, and, for Owners, schedules
 * paused by an untrustworthy clock. Hidden on a Controller without
 * Automations.
 */
export function AutomationBanners() {
    const [store] = useState(webAttentionDismissalStore)
    const { items, dismiss } = useAutomationAttention(store)
    if (items.length === 0) return null
    return (
        <div className="mb-5 flex flex-col gap-3">
            {items.map((item) => (
                <Banner
                    item={item}
                    key={attentionItemKey(item) ?? item.kind}
                    onDismiss={() => dismiss(item)}
                />
            ))}
        </div>
    )
}

function Banner({
    item,
    onDismiss,
}: {
    item: AttentionItem
    onDismiss: () => void
}) {
    const titleId = useId()
    const { title, detail } = bannerText(item)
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

function bannerText(item: AttentionItem): { title: string; detail: string } {
    switch (item.kind) {
        case 'schedulesPaused':
            return {
                title: 'Schedules are paused',
                detail: `The Controller's clock isn't synchronized, so Automations won't run on their schedules until it is. Check that the Controller is online.${
                    item.since ? ` Paused since ${sinceText(item.since)}.` : ''
                }`,
            }
        case 'runFailed':
            return item.outcome === 'failed'
                ? {
                      title: `${item.automationName} failed`,
                      detail: 'Its last run failed: none of its Devices did what it asked.',
                  }
                : {
                      title: `${item.automationName} partly failed`,
                      detail: 'Its last run partly failed: some of its Devices did not do what it asked.',
                  }
        case 'runSkipped':
            return {
                title: `${item.automationName} was skipped`,
                detail: `Its last run was skipped because ${skipReasonText(item.skipReason)}.`,
            }
        case 'needsAttention':
            return {
                title: `${item.automationName} needs attention`,
                detail: needsAttentionText(item.needsAttention).replace(
                    /^Needs attention: /,
                    ''
                ),
            }
    }
}

/** When the pause began, in this browser's time. */
function sinceText(instant: string): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    }).format(new Date(instant))
}
