import { useQueries } from 'convex/react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HomePlan, PlanOverview, PlansApi } from './plans.ts'

export type PlansRead = (
    | { state: 'loading' }
    | { state: 'failed' }
    | { state: 'loaded'; overview: PlanOverview; home: HomePlan }
) & { reload: () => void }

export function usePlansOf(options: {
    api: PlansApi
    controllerId: string | null
    signedIn: boolean
}): PlansRead {
    const { api, controllerId, signedIn } = options
    const [reading, setReading] = useState(true)
    useEffect(() => {
        if (!reading) setReading(true)
    }, [reading])
    const reload = useCallback(() => setReading(false), [])
    const queries = useMemo((): Parameters<typeof useQueries>[0] => {
        if (!reading || !signedIn || !controllerId) return {}
        return {
            overview: { query: api.overview, args: {} },
            home: { query: api.home, args: { controllerId } },
        }
    }, [api, controllerId, reading, signedIn])
    const results = useQueries(queries)
    const overview: PlanOverview | Error | undefined = results.overview
    const home: HomePlan | Error | undefined = results.home
    return useMemo(() => {
        if (overview instanceof Error || home instanceof Error) {
            return { state: 'failed', reload }
        }
        if (!overview || !home) return { state: 'loading', reload }
        return { state: 'loaded', overview, home, reload }
    }, [home, overview, reload])
}
