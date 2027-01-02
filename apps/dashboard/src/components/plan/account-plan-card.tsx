import { api, useConvex } from '@nemu/cloud'
import {
    accountPlanFacts,
    cancelPlanConfirmation,
    type PlanOverview,
    type PlanSubscription,
    planCopy,
    planInSentence,
} from '@nemu/controller/plans'
import type { Plan } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Notice } from '@nemu/ui/components/notice'
import { ArrowUpRightIcon } from 'lucide-react'
import { ConfirmButton } from '~/components/confirm-button'
import { ChooseHomes } from './choose-homes'
import { FactList } from './fact-list'
import { planPageUrl, useBillingAction } from './use-billing-action'

const FAILED = {
    payments: 'Couldn’t open payments',
    cancel: 'Couldn’t cancel the Plan',
    keep: 'Couldn’t keep the Plan',
} as const

export function AccountPlanCard({ overview }: { overview: PlanOverview }) {
    const { plan, subscription } = overview
    return (
        <Card>
            <CardHeader>
                <CardTitle>
                    <h2>{planCopy.yourPlan}</h2>
                </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
                <FactList facts={accountPlanFacts(overview)} />
                {subscription?.status === 'active' ? (
                    <ManagePlan
                        overview={overview}
                        plan={plan}
                        subscription={subscription}
                    />
                ) : (
                    <ChooseHomes overview={overview} />
                )}
            </CardContent>
        </Card>
    )
}

function ManagePlan({
    overview,
    plan,
    subscription,
}: {
    overview: PlanOverview
    plan: Plan
    subscription: PlanSubscription
}) {
    const convex = useConvex()
    const { run, busy, refused } = useBillingAction<keyof typeof FAILED>()
    const disabled = busy !== null

    return (
        <>
            <div className="flex flex-wrap gap-2">
                <ChooseHomes overview={overview} />
                <Button
                    busy={busy === 'payments'}
                    disabled={disabled}
                    onClick={() =>
                        void run('payments', () =>
                            convex.action(api.billing.portal, {
                                returnTo: planPageUrl(),
                            })
                        )
                    }
                    size="sm"
                    type="button"
                    variant="outline"
                >
                    {busy === 'payments' ? 'Opening…' : 'Manage payments'}
                    <ArrowUpRightIcon data-icon="inline-end" />
                </Button>
                {subscription.ending || subscription.next ? (
                    <Button
                        busy={busy === 'keep'}
                        disabled={disabled}
                        onClick={() =>
                            void run('keep', () =>
                                convex.action(api.billing.keep, {})
                            )
                        }
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        {busy === 'keep'
                            ? 'Keeping…'
                            : `Keep ${planInSentence(plan)}`}
                    </Button>
                ) : null}
                {subscription.ending ? null : (
                    <ConfirmButton
                        busy={busy === 'cancel'}
                        cancel="Keep Plan"
                        confirmation={cancelPlanConfirmation({
                            plan,
                            endsAt: subscription.periodEnd,
                        })}
                        disabled={disabled}
                        onConfirm={() =>
                            void run('cancel', () =>
                                convex.action(api.billing.cancel, {})
                            )
                        }
                        variant="outline"
                    >
                        Cancel Plan
                    </ConfirmButton>
                )}
            </div>
            {refused ? (
                <Notice
                    description={refused.reason}
                    title={FAILED[refused.name]}
                    tone="destructive"
                />
            ) : null}
        </>
    )
}
