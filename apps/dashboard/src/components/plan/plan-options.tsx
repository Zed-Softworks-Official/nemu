import {
    type BillingInterval,
    formatPlanDate,
    type PlanOverview,
    planName,
} from '@nemu/controller/plans'
import { PLAN_CATALOG, PLANS, type Plan } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Switch } from '@nemu/ui/components/switch'
import { type MouseEvent, useId, useRef, useState } from 'react'
import { SettingsSection } from '~/components/dashboard/settings-section'
import type { Billing } from '~/lib/billing'
import { catalogPrice } from '~/lib/plan-price'
import { ChangePlanDialog, type PlanChange } from './change-plan-dialog'
import { CheckoutAction } from './checkout-action'

const PAID_PLANS = PLANS.filter((plan) => PLAN_CATALOG[plan].homes > 0)

type Standing = {
    plan: Plan
    interval: BillingInterval | null
    ending: boolean
}

function standingOf(
    { plan, subscription }: PlanOverview,
    { current }: Billing
): Standing | null {
    if (current && !current.pastDue) return current
    return plan === 'community'
        ? null
        : {
              plan,
              interval: subscription?.interval ?? null,
              ending: subscription?.periodEnd != null,
          }
}

type Step =
    | { kind: 'none'; text: string }
    | { kind: 'checkout' | 'change'; label: string }

function stepTo(
    { plan, interval }: PlanChange,
    standing: Standing | null,
    next: Billing['next']
): Step {
    if (next?.plan === plan && next.interval === interval) {
        return { kind: 'none', text: `From ${formatPlanDate(next.startsAt)}` }
    }
    if (!standing) return { kind: 'checkout', label: 'Subscribe' }
    if (standing.plan === plan) {
        if (standing.interval !== null && standing.interval !== interval) {
            return {
                kind: 'change',
                label:
                    interval === 'annual'
                        ? 'Switch to yearly'
                        : 'Switch to monthly',
            }
        }
        return standing.ending
            ? { kind: 'checkout', label: 'Keep Plan' }
            : { kind: 'none', text: 'Current' }
    }
    return {
        kind: 'change',
        label:
            PLANS.indexOf(plan) > PLANS.indexOf(standing.plan)
                ? 'Upgrade'
                : 'Downgrade',
    }
}

function limits(plan: Plan): string {
    const { homes, backupsPerHome } = PLAN_CATALOG[plan]
    return homes === 1
        ? `1 Home · ${backupsPerHome} Cloud backups`
        : `${homes} Homes · ${backupsPerHome} Cloud backups each`
}

export function PlanOptions({
    overview,
    billing,
    paused,
    leads,
    onSubscribed,
}: {
    overview: PlanOverview
    billing: Billing
    paused: boolean
    leads: boolean
    onSubscribed: (plan: Plan, startsNow: boolean) => void
}) {
    const switchId = useId()
    const standing = standingOf(overview, billing)
    const [asked, setAsked] = useState<BillingInterval | null>(null)
    const interval = asked ?? standing?.interval ?? 'month'
    const [change, setChange] = useState<PlanChange | null>(null)
    const opener = useRef<HTMLElement | null>(null)
    const returnFocus = () => opener.current?.focus()
    const disabled = paused || billing.state !== 'ready'

    return (
        <SettingsSection
            action={
                <label
                    className="flex min-h-8 shrink-0 cursor-pointer items-center gap-2 text-sm"
                    htmlFor={switchId}
                >
                    Bill yearly
                    <Switch
                        checked={interval === 'annual'}
                        id={switchId}
                        onCheckedChange={(yearly) =>
                            setAsked(yearly ? 'annual' : 'month')
                        }
                    />
                </label>
            }
            title="Plans"
        >
            <Card className="py-0">
                <CardContent className="divide-y">
                    {PAID_PLANS.map((plan) => {
                        const step = stepTo(
                            { plan, interval },
                            standing,
                            billing.next
                        )
                        const planId = billing.planIds[plan]
                        return (
                            <div
                                className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-4"
                                key={plan}
                            >
                                <div className="min-w-0 space-y-1">
                                    <h3 className="font-medium text-base">
                                        {planName(plan)}
                                    </h3>
                                    <p className="text-muted-foreground">
                                        {limits(plan)}
                                    </p>
                                </div>
                                <div className="flex items-center gap-4 max-sm:w-full max-sm:justify-between">
                                    <p className="tabular-nums">
                                        {catalogPrice(plan, interval)}
                                    </p>
                                    {step.kind === 'none' ? (
                                        <p className="flex h-8 items-center text-muted-foreground">
                                            {step.text}
                                        </p>
                                    ) : step.kind === 'checkout' && planId ? (
                                        <CheckoutAction
                                            aria-label={`${step.label}: ${planName(plan)}`}
                                            disabled={disabled}
                                            interval={interval}
                                            onClick={(
                                                event: MouseEvent<HTMLElement>
                                            ) => {
                                                opener.current =
                                                    event.currentTarget
                                            }}
                                            onClose={returnFocus}
                                            onComplete={() =>
                                                onSubscribed(plan, true)
                                            }
                                            planId={planId}
                                            size="sm"
                                            variant={
                                                leads &&
                                                !standing &&
                                                plan === PAID_PLANS[0]
                                                    ? 'default'
                                                    : 'outline'
                                            }
                                        >
                                            {step.label}
                                        </CheckoutAction>
                                    ) : (
                                        <Button
                                            aria-label={`${step.label}: ${planName(plan)}`}
                                            disabled={disabled || !planId}
                                            onClick={(event) => {
                                                opener.current =
                                                    event.currentTarget
                                                setChange({ plan, interval })
                                            }}
                                            size="sm"
                                            type="button"
                                            variant="outline"
                                        >
                                            {step.label}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        )
                    })}
                </CardContent>
            </Card>
            {change ? (
                <ChangePlanDialog
                    billing={billing}
                    change={change}
                    onDone={() => setChange(null)}
                    onSubscribed={onSubscribed}
                    overview={overview}
                    returnFocus={returnFocus}
                />
            ) : null}
        </SettingsSection>
    )
}
