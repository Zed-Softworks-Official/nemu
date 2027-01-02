'use client'

import { useConvexAuth } from '@nemu/cloud'
import { useAccountPlan } from '@nemu/controller/plan-hooks'
import { planCopy } from '@nemu/controller/plans'
import { Skeleton } from '@nemu/ui/components/skeleton'
import Link from 'next/link'
import { PageHeader } from '~/components/dashboard/page-header'
import { LoadFailed } from '~/components/states'
import { AccountPlanCard } from './account-plan-card'
import { PastDueNotice } from './plan-page'
import { plansApi } from './plans-api'
import { useBackupStorage } from './use-backup-storage'

function useSignedInPlan() {
    const { isAuthenticated } = useConvexAuth()
    return useAccountPlan({ api: plansApi, signedIn: isAuthenticated })
}

export function PlanWithoutHome() {
    const read = useSignedInPlan()
    const { inOverview } = useBackupStorage(null)
    return (
        <main className="mx-auto flex min-h-svh w-full max-w-xl flex-col gap-6 p-6">
            <PageHeader
                back={{ href: '/setup', label: 'Set up a Home' }}
                title={planCopy.title}
            />
            {read.state === 'loaded' ? (
                <>
                    {read.overview.subscription?.status === 'past_due' ? (
                        <PastDueNotice />
                    ) : null}
                    <AccountPlanCard overview={inOverview(read.overview)} />
                </>
            ) : read.state === 'failed' ? (
                <LoadFailed
                    error={planCopy.loadFailedDetail}
                    onRetry={read.reload}
                    title={planCopy.loadFailed}
                />
            ) : (
                <Skeleton aria-busy className="h-60 w-full" />
            )}
        </main>
    )
}

export function SubscriptionLink() {
    const read = useSignedInPlan()
    if (read.state !== 'loaded' || !read.overview.subscription) return null
    return (
        <p className="mt-6 text-center text-muted-foreground text-sm">
            <Link
                className="font-medium text-foreground underline underline-offset-4"
                href="/plan"
            >
                Manage your Plan
            </Link>
        </p>
    )
}
