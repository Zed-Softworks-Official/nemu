import { api, useConvex } from '@nemu/cloud'
import {
    type BillingInterval,
    formatPlanDate,
    type PlanChoice,
    type PlanOverview,
    planInSentence,
    planName,
} from '@nemu/controller/plans'
import { PLAN_CATALOG, PLANS } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import { Notice } from '@nemu/ui/components/notice'
import { Switch } from '@nemu/ui/components/switch'
import { useId, useRef, useState } from 'react'
import { SettingsSection } from '~/components/dashboard/settings-section'
import { catalogPrice } from '~/lib/plan-price'
import {
    ChangePlanDialog,
    type PaidChoice,
    type PaidPlan,
    type PlanChange,
} from './change-plan-dialog'
import { ChooseHomesDialog } from './choose-homes-dialog'
import { planPageUrl, useBillingAction } from './use-billing-action'

const PAID_PLANS = PLANS.filter(
    (plan): plan is PaidPlan => plan !== 'community'
)

type Step =
    | { kind: 'none'; text: string | null }
    | { kind: 'checkout'; label: string }
    | { kind: 'change'; label: string; from: PlanChoice }

function stepTo(to: PaidChoice, { plan, subscription }: PlanOverview): Step {
    if (plan === 'community' || !subscription) {
        return { kind: 'checkout', label: 'Subscribe' }
    }
    const { interval, ending, next, periodEnd } = subscription
    if (next?.plan === to.plan && next.interval === to.interval) {
        return {
            kind: 'none',
            text:
                periodEnd === null
                    ? 'Next'
                    : `From ${formatPlanDate(periodEnd)}`,
        }
    }
    if (plan === to.plan && interval === to.interval) {
        return { kind: 'none', text: 'Current' }
    }
    if (ending || next) return { kind: 'none', text: null }
    const from = { plan, interval }
    if (plan === to.plan) {
        return {
            kind: 'change',
            label:
                to.interval === 'annual'
                    ? 'Switch to yearly'
                    : 'Switch to monthly',
            from,
        }
    }
    return {
        kind: 'change',
        label:
            PLANS.indexOf(to.plan) > PLANS.indexOf(plan)
                ? 'Upgrade'
                : 'Downgrade',
        from,
    }
}

function limits(plan: PaidPlan): string {
    const { homes, backupsPerHome } = PLAN_CATALOG[plan]
    return homes === 1
        ? `1 Home · ${backupsPerHome} Cloud backups`
        : `${homes} Homes · ${backupsPerHome} Cloud backups each`
}

export function PlanOptions({
    overview,
    paused,
    leads,
}: {
    overview: PlanOverview
    paused: boolean
    leads: boolean
}) {
    const switchId = useId()
    const convex = useConvex()
    const { homes, plan: currentPlan, subscription } = overview
    const [asked, setAsked] = useState<BillingInterval | null>(null)
    const interval = asked ?? subscription?.interval ?? 'month'
    const [change, setChange] = useState<PlanChange | null>(null)
    const [homesFor, setHomesFor] = useState<PaidChoice | null>(null)
    const { run, busy, refused } = useBillingAction<PaidPlan>()
    const opener = useRef<HTMLElement | null>(null)
    const disabled = paused || busy !== null
    const settled = !subscription?.ending && !subscription?.next

    function checkOut(choice: PaidChoice) {
        void run(choice.plan, () =>
            convex.action(api.billing.checkout, {
                ...choice,
                returnTo: planPageUrl(),
            })
        )
    }

    function take(to: PaidChoice, step: Step) {
        if (step.kind === 'change') {
            const periodEnd = subscription?.periodEnd ?? null
            setChange({ from: step.from, to, periodEnd })
        } else if (homes.length > PLAN_CATALOG[to.plan].homes) {
            setHomesFor(to)
        } else {
            checkOut(to)
        }
    }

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
            description={
                settled
                    ? undefined
                    : `To choose another Plan, keep your ${planInSentence(currentPlan)} first.`
            }
            title="Plans"
        >
            <Card className="py-0">
                <CardContent className="divide-y">
                    {PAID_PLANS.map((plan) => {
                        const to = { plan, interval }
                        const step = stepTo(to, overview)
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
                                        step.text ? (
                                            <p className="flex h-8 items-center text-muted-foreground">
                                                {step.text}
                                            </p>
                                        ) : null
                                    ) : (
                                        <Button
                                            aria-label={
                                                busy === plan
                                                    ? undefined
                                                    : `${step.label}: ${planName(plan)}`
                                            }
                                            busy={busy === plan}
                                            disabled={disabled}
                                            onClick={(event) => {
                                                opener.current =
                                                    event.currentTarget
                                                take(to, step)
                                            }}
                                            size="sm"
                                            type="button"
                                            variant={
                                                leads &&
                                                step.kind === 'checkout' &&
                                                plan === PAID_PLANS[0]
                                                    ? 'default'
                                                    : 'outline'
                                            }
                                        >
                                            {busy === plan
                                                ? 'Opening checkout…'
                                                : step.label}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        )
                    })}
                </CardContent>
            </Card>
            {refused ? (
                <Notice
                    description={refused.reason}
                    title="Couldn’t open checkout"
                    tone="destructive"
                />
            ) : null}
            {homesFor ? (
                <CheckoutHomes
                    choice={homesFor}
                    homes={homes}
                    onChosen={() => checkOut(homesFor)}
                    onClosed={() => {
                        setHomesFor(null)
                        opener.current?.focus()
                    }}
                />
            ) : null}
            {change ? (
                <ChangePlanDialog
                    change={change}
                    onClosed={() => {
                        setChange(null)
                        opener.current?.focus()
                    }}
                    overview={overview}
                />
            ) : null}
        </SettingsSection>
    )
}

function CheckoutHomes({
    choice: { plan },
    homes,
    onChosen,
    onClosed,
}: {
    choice: PaidChoice
    homes: PlanOverview['homes']
    onChosen: () => void
    onClosed: () => void
}) {
    const limit = PLAN_CATALOG[plan].homes
    return (
        <ChooseHomesDialog
            action="Continue to checkout"
            changingTo={plan}
            description={`The ${planInSentence(plan)} covers ${limit === 1 ? '1 Home' : `${limit} Homes`}.`}
            homes={homes}
            initial={homes
                .filter((home) => home.chosen)
                .map((home) => home.controllerId)
                .slice(0, limit)}
            limit={limit}
            onChosen={onChosen}
            onClosed={onClosed}
            title={
                limit === 1
                    ? 'Which Home should it cover?'
                    : 'Which Homes should it cover?'
            }
        />
    )
}
