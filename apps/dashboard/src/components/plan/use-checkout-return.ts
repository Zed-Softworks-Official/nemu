import { api, useConvex } from '@nemu/cloud'
import { type PlanOverview, planRefusal } from '@nemu/controller/plans'
import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'

const SLOW_AFTER_MS = 60_000

export type WaitingPlan = {
    slow: boolean
    refusal: string | null
    retry: () => Promise<void>
    dismiss: () => void
}

function forgetCheckout() {
    window.history.replaceState(null, '', window.location.pathname)
}

export function useCheckoutReturn(overview: PlanOverview): WaitingPlan | null {
    const convex = useConvex()
    const paid = useSearchParams().get('checkout') === 'done'
    const arrived =
        overview.plan !== 'community' || overview.subscription !== null
    const waiting = paid && !arrived
    const [slow, setSlow] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)

    useEffect(() => {
        if (paid && arrived) forgetCheckout()
    }, [arrived, paid])

    useEffect(() => {
        if (!waiting) return
        convex.action(api.billing.refresh, {}).catch(() => undefined)
        const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
        return () => {
            clearTimeout(timer)
            setSlow(false)
            setRefusal(null)
        }
    }, [convex, waiting])

    if (!waiting) return null
    return {
        slow,
        refusal,
        async retry() {
            setRefusal(null)
            try {
                await convex.action(api.billing.refresh, {})
            } catch (error) {
                setRefusal(planRefusal(error))
            }
        },
        dismiss: forgetCheckout,
    }
}
