import { planRefusal } from '@nemu/controller/plans'
import { useEffect, useRef, useState } from 'react'
import { navigateAway } from '~/lib/navigate-away'

export const planPageUrl = (): string =>
    new URL('/plan', window.location.origin).href

export function useBillingAction<Name extends string>() {
    const running = useRef(false)
    const [busy, setBusy] = useState<Name | null>(null)
    const [refused, setRefused] = useState<{
        name: Name
        reason: string
    } | null>(null)

    function finish() {
        running.current = false
        setBusy(null)
    }

    useEffect(() => {
        function onPageShow({ persisted }: PageTransitionEvent) {
            if (!persisted) return
            running.current = false
            setBusy(null)
        }
        window.addEventListener('pageshow', onPageShow)
        return () => window.removeEventListener('pageshow', onPageShow)
    }, [])

    async function run(
        name: Name,
        action: () => Promise<{ url: string } | null>
    ): Promise<boolean> {
        if (running.current) return false
        running.current = true
        setBusy(name)
        setRefused(null)
        try {
            const page = await action()
            if (page) navigateAway(page.url)
            else finish()
            return true
        } catch (error) {
            setRefused({ name, reason: planRefusal(error) })
            finish()
            return false
        }
    }

    return { run, busy, refused }
}
