'use client'

import { useController, useControllerSession } from '@nemu/controller'
import type { DeviceEvent, HomeLocation, HomeTimezone } from '@nemu/protocol'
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
    useState,
} from 'react'

/** The Home's timezone and location, which editors and run times need. */
export type HomeClock = {
    timezone: HomeTimezone
    location: HomeLocation | null
}

const HomeClockContext = createContext<HomeClock | null>(null)

/** The Home timezone and location; only inside `AutomationsGate`. */
export function useHomeClock(): HomeClock {
    const clock = useContext(HomeClockContext)
    if (!clock) throw new Error('useHomeClock needs an AutomationsGate')
    return clock
}

/**
 * Calls `onEvent` for every Automation push (changed, run finished), and
 * when Core says it dropped some (`homeEventsMissed`, NEM-440). Pushes
 * carry ids only, so handlers read again.
 */
export function useAutomationEvents(
    onEvent: (
        event: Extract<
            DeviceEvent,
            {
                type:
                    | 'automationChanged'
                    | 'automationRunFinished'
                    | 'homeEventsMissed'
            }
        >
    ) => void
) {
    const { connection } = useController()
    const handler = useRef(onEvent)
    handler.current = onEvent
    useEffect(
        () =>
            connection.subscribeEvents((event) => {
                if (
                    event.type === 'automationChanged' ||
                    event.type === 'automationRunFinished' ||
                    event.type === 'homeEventsMissed'
                ) {
                    handler.current(event)
                }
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
    const { connection, getHomeTimezone, getHomeLocation } = useController()
    const [clock, setClock] = useState<HomeClock | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let current = true
        const update = (change: Partial<HomeClock>) => {
            if (current) setClock((was) => (was ? { ...was, ...change } : was))
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            // Core says when it dropped pushes: read both again (NEM-440).
            const missed = event.type === 'homeEventsMissed'
            if (missed || event.type === 'homeTimezoneChanged') {
                getHomeTimezone().then(
                    (timezone) => update({ timezone }),
                    () => {}
                )
            }
            if (missed || event.type === 'homeLocationChanged') {
                getHomeLocation().then(
                    (location) => update({ location }),
                    () => {}
                )
            }
        })
        Promise.all([getHomeTimezone(), getHomeLocation()]).then(
            ([timezone, location]) => {
                if (current) setClock({ timezone, location })
            },
            (cause) => {
                if (current) setError(failureText(cause))
            }
        )
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getHomeTimezone, getHomeLocation])

    if (error) {
        return (
            <p className="text-destructive text-sm" role="alert">
                {error}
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
