'use client'

import { api, useConvex, useConvexAuth, useQuery } from '@nemu/cloud'
import { getRememberedControllerId, useController } from '@nemu/controller'
import {
    cancelUnpaidPlan,
    canStartTrial,
    type HomePlan,
    homeName,
    type PlanOverview,
    planCopy,
    showsAccountPlan,
} from '@nemu/controller/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { ConfirmButton } from '~/components/confirm-button'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { LoadFailed, TryAgain } from '~/components/states'
import { AccountPlanCard } from './account-plan-card'
import { HomePlanCard } from './home-plan-card'
import { PlanOptions } from './plan-options'
import { usePlansRead } from './plans-context'
import { planPageUrl, useBillingAction } from './use-billing-action'
import { useCheckoutReturn, type WaitingPlan } from './use-checkout-return'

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
    const { controllerId, name } = useThisHome()
    const waiting = useCheckoutReturn(overview)
    const { plan, subscription } = overview
    const offersTrial = !waiting && canStartTrial(home, overview)
    const showsAccount = showsAccountPlan(overview, home.role)
    const pastDue = subscription?.status === 'past_due'
    const sells =
        overview.billingEnabled &&
        showsAccount &&
        !pastDue &&
        (plan === 'community' || subscription !== null) &&
        overview.homes.length > 0

    return (
        <>
            {waiting ? (
                <WaitingNotice {...waiting} />
            ) : pastDue ? (
                <PastDueNotice />
            ) : null}
            <div className="grid items-start gap-4 lg:grid-cols-2">
                {showsAccount ? <AccountPlanCard overview={overview} /> : null}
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
                    leads={!offersTrial}
                    overview={overview}
                    paused={waiting !== null}
                />
            ) : null}
        </>
    )
}

export function PastDueNotice() {
    const convex = useConvex()
    const { run, busy, refused } = useBillingAction<'payment' | 'cancel'>()
    return (
        <>
            <Notice
                action={
                    <>
                        <Button
                            busy={busy === 'payment'}
                            disabled={busy !== null}
                            onClick={() =>
                                void run('payment', () =>
                                    convex.action(api.billing.portal, {
                                        returnTo: planPageUrl(),
                                    })
                                )
                            }
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {busy === 'payment' ? 'Opening…' : 'Update payment'}
                        </Button>
                        <ConfirmButton
                            busy={busy === 'cancel'}
                            cancel="Keep Plan"
                            confirmation={cancelUnpaidPlan}
                            disabled={busy !== null}
                            onConfirm={() =>
                                void run('cancel', () =>
                                    convex.action(api.billing.cancel, {})
                                )
                            }
                            variant="ghost"
                        >
                            Cancel Plan
                        </ConfirmButton>
                    </>
                }
                description="Your Plan is off until it’s paid."
                title="Your payment is past due"
                tone="warning"
            />
            {refused ? (
                <Notice
                    description={refused.reason}
                    title={
                        refused.name === 'payment'
                            ? 'Couldn’t open payments'
                            : 'Couldn’t cancel the Plan'
                    }
                    tone="destructive"
                />
            ) : null}
        </>
    )
}

function WaitingNotice({ slow, refusal, retry, dismiss }: WaitingPlan) {
    if (!slow) {
        return (
            <Notice
                busy
                description="This usually takes a few seconds."
                title="Turning on your Plan…"
            />
        )
    }
    return (
        <Notice
            action={
                <>
                    <TryAgain onClick={retry} />
                    <Button onClick={dismiss} size="sm" variant="ghost">
                        Dismiss
                    </Button>
                </>
            }
            description={
                refusal ??
                'Once your payment clears, it turns on by itself. You can leave this page.'
            }
            title="Your Plan isn’t on yet"
            tone="warning"
        />
    )
}
