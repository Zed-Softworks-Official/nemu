'use client'

import {
    attentionBannerText,
    attentionItemKey,
    useAutomationAttention,
    webAttentionDismissalStore,
} from '@nemu/controller'
import type { AttentionItem } from '@nemu/protocol'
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
import { ClockAlertIcon, XIcon } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'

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
                        <AlertDialog>
                            <AlertDialogTrigger asChild>
                                <Button
                                    aria-label={`Dismiss: ${title}`}
                                    size="icon-sm"
                                    variant="ghost"
                                >
                                    <XIcon />
                                </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                                <AlertDialogHeader>
                                    <AlertDialogTitle>
                                        Dismiss “{title}”?
                                    </AlertDialogTitle>
                                    <AlertDialogDescription>
                                        This notice won’t come back on this
                                        browser. The Automation still shows what
                                        happened.
                                    </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                    <AlertDialogCancel>
                                        Cancel
                                    </AlertDialogCancel>
                                    <AlertDialogAction onClick={onDismiss}>
                                        Dismiss
                                    </AlertDialogAction>
                                </AlertDialogFooter>
                            </AlertDialogContent>
                        </AlertDialog>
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
