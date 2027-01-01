import type { HomeLocation, HomeTimezone } from '@nemu/protocol'
import {
    type Dispatch,
    type SetStateAction,
    useCallback,
    useEffect,
    useRef,
    useState,
} from 'react'
import {
    rereadsHomeLocation,
    rereadsHomeTimezone,
} from './automation-pushes.ts'
import { useController } from './provider.tsx'
import { currentTimezoneName } from './timezones.ts'

export type HomeTimeAndPlace = {
    timezone: HomeTimezone
    location: HomeLocation | null
}

export function useHomeTimeAndPlace(): {
    loaded: HomeTimeAndPlace | null
    error: unknown
    reload: () => void
    setLoaded: Dispatch<SetStateAction<HomeTimeAndPlace | null>>
} {
    const { connection, getHomeTimezone, getHomeLocation } = useController()
    const [loaded, setLoaded] = useState<HomeTimeAndPlace | null>(null)
    const [error, setError] = useState<unknown>(null)
    const latestRead = useRef<object | null>(null)
    const reload = useCallback(() => {
        const read = {}
        latestRead.current = read
        setError(null)
        Promise.all([getHomeTimezone(), getHomeLocation()]).then(
            ([timezone, location]) => {
                if (latestRead.current === read) {
                    setLoaded({ timezone, location })
                }
            },
            (cause) => {
                if (latestRead.current === read) {
                    setError(cause ?? new Error('Read failed'))
                }
            }
        )
    }, [getHomeTimezone, getHomeLocation])

    useEffect(() => {
        reload()
        return () => {
            latestRead.current = null
        }
    }, [reload])

    useEffect(() => {
        let current = true
        const update = (change: Partial<HomeTimeAndPlace>) => {
            if (current) setLoaded((was) => (was ? { ...was, ...change } : was))
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            if (rereadsHomeTimezone(event)) {
                getHomeTimezone().then(
                    (timezone) => update({ timezone }),
                    () => {}
                )
            }
            if (rereadsHomeLocation(event)) {
                getHomeLocation().then(
                    (location) => update({ location }),
                    () => {}
                )
            }
        })
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getHomeTimezone, getHomeLocation])

    return { loaded, error, reload, setLoaded }
}

export function localTimezone(): string {
    return currentTimezoneName(Intl.DateTimeFormat().resolvedOptions().timeZone)
}

export function formTimezone(timezone: HomeTimezone): string {
    return timezone.next?.timezone ?? timezone.timezone ?? localTimezone()
}

export function effectiveDay(next: NonNullable<HomeTimezone['next']>): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeZone: next.timezone,
    }).format(new Date(next.effectiveFrom))
}

export function coordinateText(value: number | undefined): string {
    return value === undefined ? '' : String(value)
}
