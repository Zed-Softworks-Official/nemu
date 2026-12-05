'use client'

import { useController } from '@nemu/controller'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import {
    instantText,
    needsAttentionText,
    runResultText,
    type TextLookup,
    triggersSummary,
} from '@nemu/controller/automation-text'
import { AUTOMATION_LIMITS, type AutomationSummary } from '@nemu/protocol'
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
import { Skeleton } from '@nemu/ui/components/skeleton'
import { PlusIcon, TriangleAlertIcon, WorkflowIcon } from 'lucide-react'
import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import {
    failureText,
    useAutomationEvents,
    useHomeClock,
} from './automations-gate'

/** Every Automation in the Home, kept current by Automation pushes. */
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
            <p className="text-destructive text-sm" role="alert">
                {error}
            </p>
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

    const full = automations.length >= AUTOMATION_LIMITS.automations
    const newButton = full ? (
        <p className="text-muted-foreground text-sm">
            This Home has {AUTOMATION_LIMITS.automations} Automations, the most
            it can have. Delete one to add another.
        </p>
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
                <p className="text-destructive text-sm" role="alert">
                    {error}
                </p>
            ) : null}
            <ul className="divide-y rounded-sm border">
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
        <li className="space-y-1 px-4 py-3" data-automation-row>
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
                <p className="flex items-center gap-1.5 text-warning text-xs">
                    <TriangleAlertIcon className="size-3.5 shrink-0" />
                    {needsAttentionText(needsAttention)}
                </p>
            ) : null}
        </li>
    )
}
