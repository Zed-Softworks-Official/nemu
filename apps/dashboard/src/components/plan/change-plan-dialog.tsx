import { api, useConvex } from '@nemu/cloud'
import {
    formatPlanDate,
    type PlanChoice,
    type PlanFact,
    type PlanOverview,
    planInSentence,
    planName,
} from '@nemu/controller/plans'
import { changesNow, PLAN_CATALOG, PLANS } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { useState } from 'react'
import { catalogPrice } from '~/lib/plan-price'
import { FactList } from './fact-list'
import { HomePicker } from './home-picker'
import { PlanDialog } from './plan-dialog'
import { useBillingAction } from './use-billing-action'
import { useChooseHomes } from './use-choose-homes'

export type PaidPlan = 'supporter' | 'whale'
export type PaidChoice = PlanChoice & { plan: PaidPlan }

export type PlanChange = {
    from: PlanChoice
    to: PaidChoice
    periodEnd: number | null
}

const sameChoice = (one: PlanChoice, other: PlanChoice): boolean =>
    one.plan === other.plan && one.interval === other.interval

function isMade({ to }: PlanChange, overview: PlanOverview): boolean {
    const { plan, subscription } = overview
    if (!subscription) return false
    const { interval, next } = subscription
    return (
        sameChoice({ plan, interval }, to) ||
        (next !== null && sameChoice(next, to))
    )
}

function changeWords({ from, to }: PlanChange) {
    if (from.plan === to.plan) {
        return {
            title:
                to.interval === 'annual'
                    ? 'Switch to yearly billing?'
                    : 'Switch to monthly billing?',
            action: 'Switch',
            busy: 'Switching…',
        }
    }
    return PLANS.indexOf(to.plan) > PLANS.indexOf(from.plan)
        ? {
              title: `Upgrade to ${planName(to.plan)}?`,
              action: 'Upgrade',
              busy: 'Upgrading…',
          }
        : {
              title: `Downgrade to ${planName(to.plan)}?`,
              action: 'Downgrade',
              busy: 'Downgrading…',
          }
}

function chargeToday({ from, to, periodEnd }: PlanChange): string {
    if (!changesNow(from, to)) {
        const end =
            periodEnd === null ? 'this period ends' : formatPlanDate(periodEnd)
        return `Nothing is charged today. You keep your current Plan until ${end}.`
    }
    if (from.interval === to.interval) {
        return 'The difference for the rest of this period is charged to your card today.'
    }
    return to.interval === 'annual'
        ? 'Your card is charged the new price today, less what’s left of your current Plan.'
        : 'What’s left of your current Plan goes toward the new one. Your card is charged today only if that isn’t enough, and anything over goes toward later payments.'
}

function changeFacts({ from, to, periodEnd }: PlanChange): PlanFact[] {
    return [
        { label: 'Plan', value: planName(to.plan) },
        {
            label: 'New price',
            value: `${catalogPrice(to.plan, to.interval)} before tax`,
        },
        {
            label: 'Starts',
            value: changesNow(from, to)
                ? 'Now'
                : periodEnd === null
                  ? 'After this period'
                  : formatPlanDate(periodEnd),
        },
    ]
}

export function ChangePlanDialog({
    change,
    overview,
    onClosed,
}: {
    change: PlanChange
    overview: PlanOverview
    onClosed: () => void
}) {
    const { plan, interval } = change.to
    const convex = useConvex()
    const limit = PLAN_CATALOG[plan].homes
    const covered = overview.homes.filter((home) => home.covered)
    const [asksHomes, setAsksHomes] = useState(covered.length > limit)
    const [kept, setKept] = useState<string[]>([])
    const { choose, saving, refusal } = useChooseHomes()
    const { run, busy, refused } = useBillingAction<'change'>()
    const [open, setOpen] = useState(true)
    const words = changeWords(change)

    async function keepHomes() {
        const others = covered
            .map((home) => home.controllerId)
            .filter((id) => !kept.includes(id))
        const most = Math.max(limit, overview.homeLimit)
        if (await choose([...kept, ...others].slice(0, most), plan)) {
            setAsksHomes(false)
        }
    }

    async function changePlan() {
        const changed = await run('change', () =>
            convex.action(api.billing.changePlan, {
                plan,
                interval,
                now: changesNow(change.from, change.to),
            })
        )
        if (changed) setOpen(false)
    }

    return (
        <PlanDialog
            action={
                asksHomes ? (
                    <Button
                        busy={saving}
                        disabled={saving || kept.length !== limit}
                        onClick={() => void keepHomes()}
                        type="button"
                    >
                        {saving ? 'Saving…' : 'Continue'}
                    </Button>
                ) : (
                    <Button
                        busy={busy !== null}
                        disabled={busy !== null}
                        onClick={() => void changePlan()}
                        type="button"
                    >
                        {busy ? words.busy : words.action}
                    </Button>
                )
            }
            busy={saving || busy !== null}
            description={
                asksHomes
                    ? `The ${planInSentence(plan)} covers ${limit === 1 ? '1 Home' : `${limit} Homes`}.`
                    : chargeToday(change)
            }
            onClose={() => setOpen(false)}
            onClosed={onClosed}
            open={open && !isMade(change, overview)}
            title={
                asksHomes
                    ? limit === 1
                        ? 'Which Home stays covered?'
                        : 'Which Homes stay covered?'
                    : words.title
            }
        >
            {asksHomes ? (
                <HomePicker
                    disabled={saving}
                    homes={covered}
                    legend="Home to keep"
                    limit={limit}
                    onPick={setKept}
                    picked={kept}
                />
            ) : (
                <FactList facts={changeFacts(change)} />
            )}
            {refusal ? (
                <Notice
                    description={refusal}
                    title="Couldn’t change the covered Homes"
                    tone="destructive"
                />
            ) : null}
            {refused ? (
                <Notice
                    description={refused.reason}
                    title="Couldn’t change your Plan"
                    tone="destructive"
                />
            ) : null}
        </PlanDialog>
    )
}
