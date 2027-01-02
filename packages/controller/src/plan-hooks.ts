import { useQueries } from 'convex/react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HomePlan, PlanOverview, PlansApi } from './plans.ts'

export type PlansRead = (
    | { state: 'loading' }
    | { state: 'failed' }
    | { state: 'loaded'; overview: PlanOverview; home: HomePlan }
) & { reload: () => void }

export type AccountPlanRead = (
    | { state: 'loading' }
    | { state: 'failed' }
    | { state: 'loaded'; overview: PlanOverview }
) & { reload: () => void }

type Queries = Parameters<typeof useQueries>[0]

const NO_QUERIES: Queries = {}

function useReloadable(queries: Queries) {
    const [reading, setReading] = useState(true)
    useEffect(() => {
        if (!reading) setReading(true)
    }, [reading])
    const reload = useCallback(() => setReading(false), [])
    return { results: useQueries(reading ? queries : NO_QUERIES), reload }
}

export function useAccountPlan(options: {
    api: Pick<PlansApi, 'overview'>
    signedIn: boolean
}): AccountPlanRead {
    const { api, signedIn } = options
    const queries = useMemo(
        (): Queries =>
            signedIn ? { overview: { query: api.overview, args: {} } } : {},
        [api, signedIn]
    )
    const { results, reload } = useReloadable(queries)
    const overview: PlanOverview | Error | undefined = results.overview
    return useMemo(() => {
        if (overview instanceof Error) return { state: 'failed', reload }
        if (!overview) return { state: 'loading', reload }
        return { state: 'loaded', overview, reload }
    }, [overview, reload])
}

export function usePlansOf(options: {
    api: PlansApi
    controllerId: string | null
    signedIn: boolean
}): PlansRead {
    const { api, controllerId, signedIn } = options
    const queries = useMemo((): Queries => {
        if (!signedIn || !controllerId) return {}
        return {
            overview: { query: api.overview, args: {} },
            home: { query: api.home, args: { controllerId } },
        }
    }, [api, controllerId, signedIn])
    const { results, reload } = useReloadable(queries)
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
