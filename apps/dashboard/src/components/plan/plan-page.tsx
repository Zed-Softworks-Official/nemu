'use client'

import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import { getRememberedControllerId, useController } from '@nemu/controller'
import {
    canStartTrial,
    type HomePlan,
    homeName,
    type PlanOverview,
    planCopy,
    planInSentence,
    showsAccountPlan,
} from '@nemu/controller/plans'
import type { Plan } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import Link from 'next/link'
import { useEffect, useRef } from 'react'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { LoadFailed, TryAgain } from '~/components/states'
import { useBilling } from '~/lib/billing'
import { AccountPlanCard, BILLING_PATH } from './account-plan-card'
import { HomePlanCard } from './home-plan-card'
import { PlanOptions } from './plan-options'
import { usePlansRead } from './plans-context'
import { useWaitingPlan, type WaitingPlan } from './use-waiting-plan'

export function PlanPage() {
    const plans = usePlansRead()
    return (
        <Page>
            <PageHeader title={planCopy.title} />
            {plans?.state === 'loaded' ? (
                <LoadedPlan home={plans.home} overview={plans.overview} />
            ) : plans?.state === 'failed' ? (
                <LoadFailed
                    error={planCopy.loadFailedDetail}
                    onRetry={plans.reload}
                    title={planCopy.loadFailed}
                />
            ) : (
                <div aria-busy className="grid gap-4 lg:grid-cols-2">
                    <Skeleton className="h-60 w-full" />
                    <Skeleton className="h-60 w-full" />
                </div>
            )}
        </Page>
    )
}

function useThisHome(): { controllerId: string; name: string } {
    const { isAuthenticated } = useConvexAuth()
    const { status } = useController()
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const controllerId =
        status.controllerId ?? getRememberedControllerId() ?? ''
    const listed = homes?.find((home) => home.controllerId === controllerId)
    return { controllerId, name: listed ? homeName(listed) : 'This Home' }
}

function LoadedPlan({
    overview,
    home,
}: {
    overview: PlanOverview
    home: HomePlan
}) {
    const billing = useBilling()
    const { controllerId, name } = useThisHome()
    const { waiting, expect } = useWaitingPlan(overview, billing)
    const reloadBilling = useRef(billing.reload)
    reloadBilling.current = billing.reload

    const reported = JSON.stringify([overview.plan, overview.subscription])
    const lastReported = useRef(reported)
    useEffect(() => {
        if (lastReported.current === reported) return
        lastReported.current = reported
        void reloadBilling.current()
    }, [reported])

    const offersTrial = !waiting && canStartTrial(home, overview)
    const showsAccount = showsAccountPlan(overview, home.role)
    const pastDue = overview.subscription?.status === 'past_due'
    const sells =
        overview.billingEnabled &&
        showsAccount &&
        !pastDue &&
        overview.homes.length > 0

    return (
        <>
            {waiting ? (
                <WaitingNotice {...waiting} onRetry={billing.reload} />
            ) : pastDue ? (
                <Notice
                    action={
                        <Button asChild size="sm" variant="outline">
                            <Link href={BILLING_PATH}>Update payment</Link>
                        </Button>
                    }
                    description="Your Plan is off until it’s paid."
                    title="Your payment is past due"
                    tone="warning"
                />
            ) : null}
            {billing.state === 'unavailable' &&
            (sells || overview.subscription) ? (
                <Notice
                    action={<TryAgain onClick={billing.reload} />}
                    description="You can’t change your Plan until it loads."
                    title="Couldn’t load billing"
                    tone="warning"
                />
            ) : null}
            <div className="grid items-start gap-4 lg:grid-cols-2">
                {showsAccount ? (
                    <AccountPlanCard billing={billing} overview={overview} />
                ) : null}
                <HomePlanCard
                    controllerId={controllerId}
                    home={home}
                    name={name}
                    offersTrial={offersTrial}
                    overview={overview}
                />
            </div>
            {sells ? (
                <PlanOptions
                    billing={billing}
                    leads={!offersTrial}
                    onSubscribed={(plan, startsNow) => {
                        if (startsNow) expect(plan)
                        void billing.reload()
                    }}
                    overview={overview}
                    paused={waiting !== null && !waiting.slow}
                />
            ) : null}
        </>
    )
}

function WaitingNotice({
    plan,
    slow,
    dismiss,
    onRetry,
}: WaitingPlan & { plan: Plan; onRetry: () => Promise<void> }) {
    if (!slow) {
        return (
            <Notice
                busy
                description="This usually takes a few seconds."
                title={`Turning on your ${planInSentence(plan)}…`}
            />
        )
    }
    return (
        <Notice
            action={
                <>
                    <TryAgain onClick={onRetry} />
                    <Button onClick={dismiss} size="sm" variant="ghost">
                        Dismiss
                    </Button>
                </>
            }
            description="You’ve paid, and it turns on by itself. You can leave this page."
            title={`Your ${planInSentence(plan)} isn’t on yet`}
            tone="warning"
        />
    )
}
