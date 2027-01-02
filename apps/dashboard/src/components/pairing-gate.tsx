'use client'

import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import { getRememberedControllerId, useController } from '@nemu/controller'
import { usePathname, useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'

import {
    CanaryHomeList,
    ChooseCanaryHome,
    HomeNotOnCanary,
    type ListedHome,
    OtherHomesLink,
} from '~/components/canary-homes'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import {
    currentPath,
    otherDashboardHost,
    ownHandoffPath,
    rememberStayRequest,
    stayRequested,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

const PAIRING_CHECK_TIMEOUT_MS = 15_000

const OPEN = { kind: 'open' } as const satisfies GateStep

const TO_SETUP = {
    kind: 'go',
    path: '/setup',
    message: 'Redirecting to setup…',
} as const satisfies GateStep

type GateStep =
    | { kind: 'open' }
    | { kind: 'go'; path: string; message: string }
    | { kind: 'choose' }
    | { kind: 'notOnCanary' }

function nextStep(homes: ListedHome[], hasKeys: boolean): GateStep {
    if (DASHBOARD_CHANNEL === 'stable') {
        return hasKeys && homes.length > 0 ? OPEN : TO_SETUP
    }
    if (homes.length === 0) {
        return {
            kind: 'go',
            path: '/no-homes',
            message: 'None of your Homes are on Canary…',
        }
    }
    const remembered = getRememberedControllerId()
    const home = remembered
        ? homes.find((listed) => listed.controllerId === remembered)
        : homes.length === 1
          ? homes[0]
          : undefined
    if (remembered && !home) return { kind: 'notOnCanary' }
    if (!home) return { kind: 'choose' }
    if (remembered && hasKeys) return OPEN
    if (stayRequested()) return TO_SETUP
    return {
        kind: 'go',
        path: ownHandoffPath(home.controllerId, currentPath()),
        message: `Pairing this dashboard through ${otherDashboardHost()}…`,
    }
}

export function opensRememberedHome(homes: ListedHome[]): boolean {
    return nextStep(homes, true).kind === 'open'
}

export function PairingGate(props: {
    withoutHome?: Readonly<Record<string, React.ReactNode>>
    children: React.ReactNode
}) {
    const router = useRouter()
    const withoutHome = props.withoutHome?.[usePathname()]
    const needsHome = !withoutHome
    const { isAuthenticated, isLoading: authLoading } = useConvexAuth()
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const { pairingLoss } = useController()
    const [hasKeys, setHasKeys] = useState<boolean | null>(null)

    useEffect(rememberStayRequest, [])

    useEffect(() => {
        const controllerId = getRememberedControllerId()
        if (!controllerId) {
            setHasKeys(false)
            return
        }
        let live = true
        dashboardKeyStore.load(controllerId).then(
            (record) => {
                if (live) setHasKeys(record !== null)
            },
            () => {
                if (live) setHasKeys(false)
            }
        )
        return () => {
            live = false
        }
    }, [])

    useEffect(() => {
        if (!pairingLoss || !needsHome) return
        router.replace(`/setup?pairAgain=${pairingLoss.reason}`)
    }, [needsHome, pairingLoss, router])

    const step =
        isAuthenticated && hasKeys !== null && homes !== undefined
            ? nextStep(homes, hasKeys)
            : hasKeys && (authLoading || isAuthenticated)
              ? OPEN
              : null
    const isUnresolved =
        step === null && (authLoading || hasKeys === null || isAuthenticated)
    const goTo = step?.kind === 'go' ? step.path : null

    useEffect(() => {
        if (authLoading || pairingLoss || !goTo || !needsHome) return
        router.replace(goTo)
    }, [authLoading, pairingLoss, goTo, needsHome, router])

    useEffect(() => {
        if (!isUnresolved) return
        const timedOut = window.setTimeout(() => {
            router.replace('/no-homes')
        }, PAIRING_CHECK_TIMEOUT_MS)
        return () => {
            window.clearTimeout(timedOut)
        }
    }, [isUnresolved, router])

    if (isUnresolved) {
        return (
            <div className="flex min-h-svh items-center justify-center text-muted-foreground text-sm">
                Checking this browser’s access…
            </div>
        )
    }

    if (step === null) {
        return (
            <div className="flex min-h-svh items-center justify-center text-muted-foreground text-sm">
                Signing in…
            </div>
        )
    }

    if (withoutHome && (pairingLoss || step.kind !== 'open')) {
        return withoutHome
    }

    if (homes && step?.kind === 'choose') {
        return <ChooseCanaryHome homes={homes} path={currentPath()} />
    }

    if (homes && step?.kind === 'notOnCanary') {
        return (
            <main className="flex min-h-svh items-center justify-center bg-background p-6">
                <div className="w-full max-w-md space-y-6">
                    <HomeNotOnCanary path={currentPath()} />
                    <CanaryHomeList homes={homes} path={currentPath()} />
                    <OtherHomesLink className="text-center text-muted-foreground text-sm" />
                </div>
            </main>
        )
    }

    if (pairingLoss || step?.kind !== 'open') {
        return (
            <div className="flex min-h-svh items-center justify-center text-muted-foreground text-sm">
                {step?.kind === 'go' && !pairingLoss
                    ? step.message
                    : TO_SETUP.message}
            </div>
        )
    }

    return props.children
}
