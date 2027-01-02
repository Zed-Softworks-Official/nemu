'use client'

import { trialEndingNotice } from '@nemu/controller/plans'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { CloudIcon } from 'lucide-react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { usePlansRead } from './plans-context'

export function TrialBanner() {
    const plans = usePlansRead()
    const pathname = usePathname()
    if (plans?.state !== 'loaded') return null
    const notice = trialEndingNotice(plans.home, Date.now())
    if (!notice) return null
    return (
        <Notice
            {...notice}
            action={
                plans.overview.billingEnabled && pathname !== '/plan' ? (
                    <Button asChild size="sm" variant="outline">
                        <Link href="/plan">See Plans</Link>
                    </Button>
                ) : undefined
            }
            icon={CloudIcon}
            tone="warning"
        />
    )
}
