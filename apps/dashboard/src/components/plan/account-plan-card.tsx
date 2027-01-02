import {
    accountPlanFacts,
    cancelPlanConfirmation,
    type PlanOverview,
    planCopy,
} from '@nemu/controller/plans'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Notice } from '@nemu/ui/components/notice'
import { ArrowUpRightIcon } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { ConfirmButton } from '~/components/confirm-button'
import { type Billing, renewalOf } from '~/lib/billing'
import { ChooseHomes } from './choose-homes'
import { FactList } from './fact-list'

export const BILLING_PATH = '/account/billing'

export function AccountPlanCard({
    overview,
    billing,
}: {
    overview: PlanOverview
    billing: Billing
}) {
    const [canceling, setCanceling] = useState(false)
    const [failed, setFailed] = useState(false)
    const { current, cancel } = billing
    const subscribed = overview.subscription !== null || current !== null

    async function cancelPlan() {
        if (!cancel) return
        setCanceling(true)
        setFailed(false)
        try {
            await cancel()
        } catch {
            setFailed(true)
        } finally {
            setCanceling(false)
        }
    }

    return (
        <Card>
            <CardHeader>
                <CardTitle>
                    <h2>{planCopy.yourPlan}</h2>
                </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
                <FactList
                    facts={accountPlanFacts(
                        overview,
                        renewalOf(overview, billing)
                    )}
                />
                {subscribed ||
                (overview.homeLimit > 0 &&
                    overview.homes.length > overview.homeLimit) ? (
                    <div className="flex flex-wrap gap-2">
                        <ChooseHomes overview={overview} />
                        {subscribed ? (
                            <Button asChild size="sm" variant="outline">
                                <Link href={BILLING_PATH}>
                                    Payments
                                    <ArrowUpRightIcon data-icon="inline-end" />
                                </Link>
                            </Button>
                        ) : null}
                        {cancel && current ? (
                            <ConfirmButton
                                busy={canceling}
                                cancel="Keep Plan"
                                confirmation={cancelPlanConfirmation({
                                    plan: current.plan,
                                    endsAt: current.pastDue
                                        ? null
                                        : current.periodEnd,
                                })}
                                onConfirm={() => void cancelPlan()}
                                variant="outline"
                            >
                                Cancel Plan
                            </ConfirmButton>
                        ) : null}
                    </div>
                ) : null}
                {failed ? (
                    <Notice
                        description="Your Plan hasn’t changed."
                        title="Couldn’t cancel the Plan"
                        tone="destructive"
                    />
                ) : null}
            </CardContent>
        </Card>
    )
}
