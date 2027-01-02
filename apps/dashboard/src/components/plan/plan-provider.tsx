'use client'

import { useConvexAuth } from '@nemu/cloud'
import { getRememberedControllerId, useController } from '@nemu/controller'
import { usePlansOf } from '@nemu/controller/plan-hooks'
import { type ReactNode, useMemo } from 'react'
import { plansApi } from './plans-api'
import { PlansContext } from './plans-context'
import { useBackupStorage } from './use-backup-storage'

export function PlanProvider({ children }: { children: ReactNode }) {
    const { isAuthenticated } = useConvexAuth()
    const { status } = useController()
    const controllerId = status.controllerId ?? getRememberedControllerId()
    const read = usePlansOf({
        api: plansApi,
        controllerId,
        signedIn: isAuthenticated,
    })
    const { inOverview, inHome } = useBackupStorage(controllerId)
    const plans = useMemo(
        () =>
            read.state === 'loaded'
                ? {
                      ...read,
                      overview: inOverview(read.overview),
                      home: inHome(read.home),
                  }
                : read,
        [inHome, inOverview, read]
    )
    return <PlansContext value={plans}>{children}</PlansContext>
}
