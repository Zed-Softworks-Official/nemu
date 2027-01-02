import {
    type BillingInterval,
    formatPlanDate,
    type PlanFact,
    type PlanOverview,
    planInSentence,
    planName,
} from '@nemu/controller/plans'
import { PLAN_CATALOG, type Plan } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { useCallback, useEffect, useRef, useState } from 'react'
import { TryAgain } from '~/components/states'
import type { Billing, PricePreview } from '~/lib/billing'
import { perInterval } from '~/lib/plan-price'
import { CheckoutAction } from './checkout-action'
import { FactList } from './fact-list'
import { HomePicker } from './home-picker'
import { PlanDialog } from './plan-dialog'
import { useChooseHomes } from './use-choose-homes'

export type PlanChange = { plan: Plan; interval: BillingInterval }

type Price =
    | { state: 'loading' }
    | { state: 'failed' }
    | { state: 'loaded'; preview: PricePreview }

function priceFacts(
    { price, dueNow, startsAt }: PricePreview,
    { plan, interval }: PlanChange
): PlanFact[] {
    return [
        { label: 'Plan', value: planName(plan) },
        { label: 'New price', value: perInterval(price, interval) },
        ...(dueNow ? [{ label: 'Due today', value: dueNow }] : []),
        {
            label: 'Takes effect',
            value: startsAt === null ? 'Now' : formatPlanDate(startsAt),
        },
    ]
}

export function ChangePlanDialog({
    change,
    overview,
    billing,
    onDone,
    onSubscribed,
    returnFocus,
}: {
    change: PlanChange
    overview: PlanOverview
    billing: Billing
    onDone: () => void
    onSubscribed: (plan: Plan, startsNow: boolean) => void
    returnFocus: () => void
}) {
    const limit = PLAN_CATALOG[change.plan].homes
    const covered = overview.homes.filter((home) => home.covered)
    const [asksHomes, setAsksHomes] = useState(covered.length > limit)
    const [kept, setKept] = useState<string[]>([])
    const { choose, saving, refusal } = useChooseHomes()
    const [price, setPrice] = useState<Price>({ state: 'loading' })
    const [open, setOpen] = useState(true)
    const checkingOut = useRef(false)
    const preview = useRef(billing.preview)
    preview.current = billing.preview
    const { plan, interval } = change

    const readPrice = useCallback(async () => {
        setPrice({ state: 'loading' })
        try {
            setPrice({
                state: 'loaded',
                preview: await preview.current(plan, interval),
            })
        } catch {
            setPrice({ state: 'failed' })
        }
    }, [interval, plan])

    useEffect(() => {
        if (!asksHomes) void readPrice()
    }, [asksHomes, readPrice])

    async function keepHomes() {
        const others = covered
            .map((home) => home.controllerId)
            .filter((id) => !kept.includes(id))
        const most = Math.max(limit, overview.homeLimit)
        if (await choose([...kept, ...others].slice(0, most), plan)) {
            setAsksHomes(false)
        }
    }

    const planId = billing.planIds[plan]
    const loaded = price.state === 'loaded' ? price.preview : null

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
                ) : planId && loaded ? (
                    <CheckoutAction
                        interval={interval}
                        onClick={() => {
                            checkingOut.current = true
                            setOpen(false)
                        }}
                        onClose={returnFocus}
                        onComplete={() =>
                            onSubscribed(plan, loaded.startsAt === null)
                        }
                        planId={planId}
                    >
                        Continue to checkout
                    </CheckoutAction>
                ) : (
                    <Button disabled type="button">
                        Continue to checkout
                    </Button>
                )
            }
            description={
                asksHomes
                    ? `The ${planInSentence(plan)} covers ${limit === 1 ? '1 Home' : `${limit} Homes`}.`
                    : 'Nothing changes until you confirm at checkout.'
            }
            onClose={() => setOpen(false)}
            onClosed={() => {
                if (!checkingOut.current) returnFocus()
                onDone()
            }}
            open={open}
            title={
                asksHomes
                    ? limit === 1
                        ? 'Which Home stays covered?'
                        : 'Which Homes stay covered?'
                    : 'Change your Plan'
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
            ) : loaded ? (
                <FactList facts={priceFacts(loaded, change)} />
            ) : price.state === 'failed' ? (
                <Notice
                    action={<TryAgain onClick={readPrice} />}
                    description="Your Plan hasn’t changed."
                    title="Couldn’t load the new price"
                    tone="destructive"
                />
            ) : (
                <div aria-busy className="space-y-3">
                    <Skeleton className="h-5 w-full" />
                    <Skeleton className="h-5 w-full" />
                    <Skeleton className="h-5 w-full" />
                </div>
            )}
            {refusal ? (
                <Notice
                    description={refusal}
                    title="Couldn’t change the covered Homes"
                    tone="destructive"
                />
            ) : null}
        </PlanDialog>
    )
}
