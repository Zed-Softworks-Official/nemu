'use client'

import { useController, useControllerSession } from '@nemu/controller'
import {
    AUTOMATION_LIMIT_TEXT,
    atAutomationLimit,
} from '@nemu/controller/automation-checks'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import {
    instantText,
    needsAttentionText,
    runResultText,
    type TextLookup,
    triggersSummary,
} from '@nemu/controller/automation-text'
import type { AutomationSummary } from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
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
import { Skeleton } from '@nemu/ui/components/skeleton'
import { PlusIcon, TriangleAlertIcon, WorkflowIcon } from 'lucide-react'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { HomeTimeAndPlace } from '~/components/dashboard/home-time-and-place'
import {
    failureText,
    LoadFailed,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'

export function HomeTimezoneSetup() {
    const session = useControllerSession()
    const { timezone } = useHomeClock()
    if (session?.role !== 'owner' || timezone.timezone !== null) return null
    return (
        <section aria-label="Set up schedules" className="space-y-3">
            <p className="text-muted-foreground text-sm">
                Set the Home timezone so Automations can run at set times. This
                browser’s timezone is filled in: check it, then save.
            </p>
            <HomeTimeAndPlace />
        </section>
    )
}

export function AutomationList() {
    const { listAutomations } = useController()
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

    useEffect(() => {
        void refresh()
    }, [refresh])
    useAutomationEvents(() => void refresh())

    if (error && automations === null) {
        return (
            <LoadFailed
                error={error}
                onRetry={() => void refresh()}
                title="Couldn’t load the Automations"
            />
        )
    }
    if (automations === null) {
        return (
            <div className="space-y-3">
                <Skeleton className="h-20 w-full" />
                <Skeleton className="h-20 w-full" />
            </div>
        )
    }

    const newButton = atAutomationLimit(automations.length) ? (
        <p className="text-muted-foreground text-sm">{AUTOMATION_LIMIT_TEXT}</p>
    ) : (
        <Button asChild size="sm">
            <Link href="/automations/new">
                <PlusIcon data-icon="inline-start" />
                New Automation
            </Link>
        </Button>
    )

    if (automations.length === 0) {
        return (
            <Empty className="border">
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <WorkflowIcon />
                    </EmptyMedia>
                    <EmptyTitle>No Automations yet</EmptyTitle>
                    <EmptyDescription>
                        Automations run on the Controller at set times or when a
                        Device changes, even without the internet.
                    </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>{newButton}</EmptyContent>
            </Empty>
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
            {error ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void refresh()}
                            size="sm"
                            variant="outline"
                        >
                            Try again
                        </Button>
                    }
                    description={`These are the last known Automations. ${error}`}
                    title="Couldn’t update the Automations"
                    tone="destructive"
                />
            ) : null}
            <ul className="divide-y rounded-sm bg-card shadow-xs ring-1 ring-foreground/10">
                {automations.map((automation) => (
                    <AutomationRow
                        automation={automation}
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
    lookup,
}: {
    automation: AutomationSummary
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
                <Badge variant={automation.enabled ? 'soft' : 'outline'}>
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
                    ? `${runResultText(lastRun)} · ${instantText(lastRun.ranAt ?? lastRun.dueAt, timezone.timezone)}`
                    : 'Never run'}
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
