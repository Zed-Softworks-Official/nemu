'use client'

import { api, useConvexAuth } from '@nemu/cloud'
import { getRememberedControllerId, useController } from '@nemu/controller'
import { usePlansOf } from '@nemu/controller/plan-hooks'
import type { PlansApi } from '@nemu/controller/plans'
import type { ReactNode } from 'react'
import { PlansContext } from './plans-context'

export const plansApi: PlansApi = {
    overview: api.plans.overview,
    home: api.plans.home,
}

export function PlanProvider({ children }: { children: ReactNode }) {
    const { isAuthenticated } = useConvexAuth()
    const { controllerId } = useController().status
    const plans = usePlansOf({
        api: plansApi,
        controllerId: controllerId ?? getRememberedControllerId(),
        signedIn: isAuthenticated,
    })
    return <PlansContext value={plans}>{children}</PlansContext>
}
