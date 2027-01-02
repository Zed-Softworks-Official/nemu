'use client'

import { failureTitle, STALE_VALUES, useController } from '@nemu/controller'
import {
    AUTOMATION_LIMIT_TEXT,
    atAutomationLimit,
} from '@nemu/controller/automation-checks'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import {
    automationCopy,
    instantText,
    needsAttentionText,
    runResultText,
    type TextLookup,
    triggersSummary,
} from '@nemu/controller/automation-text'
import type { AutomationSummary } from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { PlusIcon, TriangleAlertIcon, WorkflowIcon } from 'lucide-react'
import Link from 'next/link'
import { useCallback, useState } from 'react'
import { HomeTimeAndPlace } from '~/components/dashboard/home-time-and-place'
import { EmptyState, LoadFailed, TryAgain } from '~/components/states'
import { useLastKnownSession } from '~/lib/use-last-known'
import { useConnected, useOnConnect } from '~/lib/use-on-reconnect'
import {
    failureText,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'

export function HomeTimezoneSetup() {
    const session = useLastKnownSession()
    const { timezone } = useHomeClock()
    if (session?.role !== 'owner' || timezone.timezone !== null) return null
    return (
        <section aria-label="Set up schedules" className="space-y-3">
            <p className="text-muted-foreground text-sm">
                {automationCopy.needsTimezone} This browser’s timezone is filled
                in when you change it: check it, then save.
            </p>
            <HomeTimeAndPlace />
        </section>
    )
}

export function AutomationList() {
    const { listAutomations } = useController()
    const connected = useConnected()
    const lookup: TextLookup = { fields: useStateFieldsIfAny() }
    const [automations, setAutomations] = useState<AutomationSummary[] | null>(
        null
    )
    const [error, setError] = useState<string | null>(null)

    const refresh = useCallback(async () => {
        try {
            setAutomations(await listAutomations())
            setError(null)
        } catch (cause) {
            setError(failureText(cause))
        }
    }, [listAutomations])

    useOnConnect(refresh)
    useAutomationEvents(() => void refresh())

    if (automations === null) {
        if (!connected) return null
        return error ? (
            <LoadFailed
                error={error}
                onRetry={refresh}
                title={failureTitle.loadAutomations}
            />
        ) : (
            <div className="space-y-3">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
            </div>
        )
    }

    const newButton = atAutomationLimit(automations.length) ? (
        <p className="text-muted-foreground text-sm">{AUTOMATION_LIMIT_TEXT}</p>
    ) : !connected ? (
        <Button disabled size="sm">
            <PlusIcon data-icon="inline-start" />
            {automationCopy.newAutomation}
        </Button>
    ) : (
        <Button asChild size="sm">
            <Link href="/automations/new">
                <PlusIcon data-icon="inline-start" />
                {automationCopy.newAutomation}
            </Link>
        </Button>
    )

    const refreshFailed =
        error && connected ? (
            <Notice
                action={<TryAgain onClick={refresh} />}
                description={`${STALE_VALUES} ${error}`}
                title={failureTitle.refreshAutomations}
                tone="destructive"
            />
        ) : null

    if (automations.length === 0) {
        return (
            <div className="space-y-4">
                {refreshFailed}
                <EmptyState
                    action={newButton}
                    description={automationCopy.noneYet.description}
                    icon={WorkflowIcon}
                    title={automationCopy.noneYet.title}
                />
            </div>
        )
    }

    return (
        <div className="space-y-4">
            <div className="flex items-center justify-between gap-4">
                <p className="text-muted-foreground text-sm">
                    {automations.length === 1
                        ? '1 Automation'
                        : `${automations.length} Automations`}
                </p>
                {newButton}
            </div>
            {refreshFailed}
            <ul className="divide-y rounded-sm bg-card shadow-xs ring-1 ring-foreground/10">
                {automations.map((automation) => (
                    <AutomationRow
                        automation={automation}
                        current={connected && !error}
                        key={automation.id}
                        lookup={lookup}
                    />
                ))}
            </ul>
        </div>
    )
}

function AutomationRow({
    automation,
    current,
    lookup,
}: {
    automation: AutomationSummary
    current: boolean
    lookup: TextLookup
}) {
    const { timezone } = useHomeClock()
    const { lastRun, needsAttention } = automation
    return (
        <li className="space-y-1 px-6 py-4" data-automation-row>
            <div className="flex items-center justify-between gap-3">
                <Link
                    className="font-medium hover:underline"
                    href={`/automations/${automation.id}`}
                >
                    {automation.name}
                </Link>
                <Badge
                    variant={current && automation.enabled ? 'soft' : 'outline'}
                >
                    {automation.enabled ? 'On' : 'Off'}
                </Badge>
            </div>
            <p className="text-sm">
                {triggersSummary(
                    automation.firstTrigger,
                    automation.triggerKinds.length,
                    lookup
                )}
            </p>
            <p className="text-muted-foreground text-xs">
                {lastRun
                    ? `Last run ${instantText(lastRun.ranAt ?? lastRun.dueAt, timezone.timezone)} · ${runResultText(lastRun)}`
                    : automationCopy.neverRun}
            </p>
            {needsAttention ? (
                <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
                    <TriangleAlertIcon
                        aria-hidden
                        className="size-4 shrink-0 text-warning"
                    />
                    {needsAttentionText(needsAttention)}
                </p>
            ) : null}
        </li>
    )
}
