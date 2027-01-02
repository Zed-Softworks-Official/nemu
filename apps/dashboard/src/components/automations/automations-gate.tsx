'use client'

import {
    failureTitle,
    isUnreachable,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import { rereadsAutomationList } from '@nemu/controller/automation-pushes'
import { automationCopy } from '@nemu/controller/automation-text'
import {
    type HomeTimeAndPlace,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import type { DeviceEvent } from '@nemu/protocol'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { ServerOffIcon } from 'lucide-react'
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useRef,
} from 'react'
import {
    EmptyState,
    LoadFailed,
    UnreachableEmpty,
    UnreachableNotice,
} from '~/components/states'
import { useLastKnownSession } from '~/lib/use-last-known'
import { useConnected, useOnReconnect } from '~/lib/use-on-reconnect'

export type HomeClock = HomeTimeAndPlace

const HomeClockContext = createContext<HomeClock | null>(null)

export function useHomeClock(): HomeClock {
    const clock = useContext(HomeClockContext)
    if (!clock) throw new Error('useHomeClock needs an AutomationsGate')
    return clock
}

export function useAutomationEvents(onEvent: (event: DeviceEvent) => void) {
    const { connection } = useController()
    const handler = useRef(onEvent)
    handler.current = onEvent
    useEffect(
        () =>
            connection.subscribeEvents((event) => {
                if (rereadsAutomationList(event)) handler.current(event)
            }),
        [connection]
    )
}

export function failureText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

export function AutomationsGate({ children }: { children: ReactNode }) {
    const session = useLastKnownSession()
    if (session === null) return <NothingYet />
    if (!session.features.includes('automations')) {
        return (
            <EmptyState
                description={automationCopy.unsupported.description}
                icon={ServerOffIcon}
                title={automationCopy.unsupported.title}
            />
        )
    }
    return <HomeClockProvider>{children}</HomeClockProvider>
}

function NothingYet() {
    const { status } = useController()
    if (isUnreachable(status)) return <UnreachableEmpty what="Automations" />
    return (
        <div className="space-y-3">
            <p className="sr-only">Connecting to the Controller</p>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
        </div>
    )
}

function HomeClockProvider({ children }: { children: ReactNode }) {
    const { status } = useController()
    const connected = useConnected()
    const { loaded: clock, error, reload } = useHomeTimeAndPlace()
    useOnReconnect(reload)

    if (clock === null) {
        return error && connected ? (
            <LoadFailed
                error={failureText(error)}
                onRetry={reload}
                title={failureTitle.loadHomeTimeAndPlace}
            />
        ) : (
            <NothingYet />
        )
    }
    return (
        <HomeClockContext.Provider value={clock}>
            <div className="space-y-6">
                {isUnreachable(status) ? (
                    <UnreachableNotice
                        description={unreachableDetail.controls}
                    />
                ) : null}
                {children}
            </div>
        </HomeClockContext.Provider>
    )
}
