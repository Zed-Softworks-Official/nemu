import type { PlanOverview } from '@nemu/controller/plans'
import type { Plan } from '@nemu/protocol/plans'
import { useEffect, useState } from 'react'
import type { Billing } from '~/lib/billing'

const SLOW_AFTER_MS = 60_000

export type WaitingPlan = { plan: Plan; slow: boolean; dismiss: () => void }

export function useWaitingPlan(
    overview: PlanOverview,
    billing: Billing
): { waiting: WaitingPlan | null; expect: (plan: Plan) => void } {
    const [submitted, setSubmitted] = useState<Plan | null>(null)
    const [dismissed, setDismissed] = useState<Plan | null>(null)
    const [slow, setSlow] = useState<Plan | null>(null)
    const { current, refreshing } = billing
    const paidFor =
        submitted ??
        (current && !current.pastDue && !refreshing ? current.plan : null)
    const plan =
        paidFor && paidFor !== overview.plan && paidFor !== dismissed
            ? paidFor
            : null

    useEffect(() => {
        if (submitted === overview.plan) setSubmitted(null)
    }, [overview.plan, submitted])

    useEffect(() => {
        if (!plan) return
        const timer = setTimeout(() => setSlow(plan), SLOW_AFTER_MS)
        return () => {
            clearTimeout(timer)
            setSlow(null)
        }
    }, [plan])

    return {
        waiting: plan
            ? {
                  plan,
                  slow: slow === plan,
                  dismiss: () => {
                      setDismissed(plan)
                      setSubmitted(null)
                  },
              }
            : null,
        expect: (next) => {
            setDismissed(null)
            setSubmitted(next)
        },
    }
}
