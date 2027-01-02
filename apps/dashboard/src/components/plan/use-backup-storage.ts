import { type ConvexReactClient, useConvex } from '@nemu/cloud'
import type { HomePlan, PlanOverview } from '@nemu/controller/plans'
import { useEffect, useMemo, useState } from 'react'
import { useCloudBackupConvex } from '~/lib/cloud-backup-convex'
import { plansApi } from './plans-api'

type Stored = { account: number | null; home: number | null }

const UNKNOWN: Stored = { account: null, home: null }

function watchStored(
    convex: ConvexReactClient,
    controllerId: string | null,
    show: (change: Partial<Stored>) => void
): () => void {
    const overview = convex.watchQuery(plansApi.overview, {})
    const home = controllerId
        ? convex.watchQuery(plansApi.home, { controllerId })
        : null
    const readAccount = () =>
        show({ account: resultOf(overview)?.usedBytes ?? null })
    const readHome = () =>
        show({ home: (home && resultOf(home)?.backup?.usedBytes) ?? null })
    const stops = [overview.onUpdate(readAccount), home?.onUpdate(readHome)]
    readAccount()
    readHome()
    return () => {
        for (const stop of stops) stop?.()
    }
}

function resultOf<T>(watch: { localQueryResult(): T | undefined }) {
    try {
        return watch.localQueryResult()
    } catch {
        return undefined
    }
}

export function useBackupStorage(controllerId: string | null) {
    const own = useConvex()
    const backups = useCloudBackupConvex()
    const elsewhere = backups !== own
    const [stored, setStored] = useState(UNKNOWN)

    useEffect(() => {
        setStored(UNKNOWN)
        if (!elsewhere || !backups) return
        return watchStored(backups, controllerId, (change) =>
            setStored((before) => ({ ...before, ...change }))
        )
    }, [backups, controllerId, elsewhere])

    return useMemo(
        () => ({
            inOverview: (overview: PlanOverview): PlanOverview =>
                elsewhere
                    ? { ...overview, usedBytes: stored.account }
                    : overview,
            inHome: (home: HomePlan): HomePlan =>
                elsewhere && home.backup
                    ? {
                          ...home,
                          backup: { ...home.backup, usedBytes: stored.home },
                      }
                    : home,
        }),
        [elsewhere, stored]
    )
}
