import { api, useConvex } from '@nemu/cloud'
import { planRefusal } from '@nemu/controller/plans'
import type { Plan } from '@nemu/protocol/plans'
import { useState } from 'react'

export function useChooseHomes() {
    const convex = useConvex()
    const [saving, setSaving] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)

    async function choose(
        controllerIds: string[],
        changingTo?: Plan
    ): Promise<boolean> {
        setSaving(true)
        setRefusal(null)
        try {
            await convex.mutation(api.plans.chooseHomes, {
                controllerIds,
                changingTo,
            })
            return true
        } catch (error) {
            setRefusal(planRefusal(error))
            return false
        } finally {
            setSaving(false)
        }
    }

    return { choose, saving, refusal }
}
