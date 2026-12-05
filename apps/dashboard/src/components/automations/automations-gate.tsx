'use client'

import { useController, useControllerSession } from '@nemu/controller'
import { rereadsAutomationList } from '@nemu/controller/automation-pushes'
import {
    type HomeTimeAndPlace,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import type { DeviceEvent } from '@nemu/protocol'
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { ServerOffIcon } from 'lucide-react'
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useRef,
} from 'react'

/** The Home's timezone and location, which editors and run times need. */
export type HomeClock = HomeTimeAndPlace

const HomeClockContext = createContext<HomeClock | null>(null)

/** The Home timezone and location; only inside `AutomationsGate`. */
export function useHomeClock(): HomeClock {
    const clock = useContext(HomeClockContext)
    if (!clock) throw new Error('useHomeClock needs an AutomationsGate')
    return clock
}

/**
 * Calls `onEvent` for every push that calls for reading the Automation list
 * again (`rereadsAutomationList`). Pushes carry ids only, so handlers read
 * again.
 */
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

/**
 * Shows its children only when the connected Controller announces
 * Automations, with the Home timezone and location read for them. The
 * session is read again on every new connection, so everything inside
 * mounts afresh and reads again after a reconnect, catching pushes lost
 * while away.
 */
export function AutomationsGate({ children }: { children: ReactNode }) {
    const session = useControllerSession()
    if (session === null) {
        return (
            <div className="space-y-3">
                <p className="sr-only">Connecting to the Controller</p>
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-16 w-full" />
            </div>
        )
    }
    if (!session.features.includes('automations')) {
        return (
            <Empty className="border">
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <ServerOffIcon />
                    </EmptyMedia>
                    <EmptyTitle>Automations aren't available</EmptyTitle>
                    <EmptyDescription>
                        This Controller doesn't run Automations yet. Update it
                        to use them.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        )
    }
    return <HomeClockProvider>{children}</HomeClockProvider>
}

function HomeClockProvider({ children }: { children: ReactNode }) {
    const { loaded: clock, error } = useHomeTimeAndPlace()

    if (error) {
        return (
            <p className="text-destructive text-sm" role="alert">
                {failureText(error)}
            </p>
        )
    }
    if (clock === null) return <Skeleton className="h-16 w-full" />
    return (
        <HomeClockContext.Provider value={clock}>
            {children}
        </HomeClockContext.Provider>
    )
}
