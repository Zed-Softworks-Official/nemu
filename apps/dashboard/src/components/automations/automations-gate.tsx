'use client'

import { useController, useControllerSession } from '@nemu/controller'
import { rereadsAutomationList } from '@nemu/controller/automation-pushes'
import {
    type HomeTimeAndPlace,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import type { DeviceEvent } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { RefreshCwIcon, ServerOffIcon, TriangleAlertIcon } from 'lucide-react'
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useRef,
    useState,
} from 'react'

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

export function LoadFailed({
    title,
    error,
    onRetry,
}: {
    title: string
    error: string
    onRetry: () => void
}) {
    return (
        <Empty className="border" role="alert">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <TriangleAlertIcon />
                </EmptyMedia>
                <EmptyTitle>{title}</EmptyTitle>
                <EmptyDescription>{error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <Button
                    onClick={onRetry}
                    size="sm"
                    type="button"
                    variant="outline"
                >
                    <RefreshCwIcon data-icon="inline-start" />
                    Try again
                </Button>
            </EmptyContent>
        </Empty>
    )
}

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
                    <EmptyTitle>Automations aren’t available</EmptyTitle>
                    <EmptyDescription>
                        This Controller doesn’t run Automations yet. Update it
                        to use them.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        )
    }
    return <HomeClockProvider>{children}</HomeClockProvider>
}

function HomeClockProvider({ children }: { children: ReactNode }) {
    const [attempt, setAttempt] = useState(0)
    return (
        <HomeClockLoader
            key={attempt}
            onRetry={() => setAttempt((was) => was + 1)}
        >
            {children}
        </HomeClockLoader>
    )
}

function HomeClockLoader({
    children,
    onRetry,
}: {
    children: ReactNode
    onRetry: () => void
}) {
    const { loaded: clock, error } = useHomeTimeAndPlace()

    if (error) {
        return (
            <LoadFailed
                error={failureText(error)}
                onRetry={onRetry}
                title="Couldn’t load the Home time and place"
            />
        )
    }
    if (clock === null) return <Skeleton className="h-16 w-full" />
    return (
        <HomeClockContext.Provider value={clock}>
            {children}
        </HomeClockContext.Provider>
    )
}
