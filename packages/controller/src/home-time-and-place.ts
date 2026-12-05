/**
 * The Home timezone and Home location (NEM-415) as the dashboard and the
 * mobile app read and show them. The hook is tested through each app's
 * Home settings and Automation screens.
 */
import type { HomeLocation, HomeTimezone } from '@nemu/protocol'
import { type Dispatch, type SetStateAction, useEffect, useState } from 'react'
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

/**
 * The Home timezone and Home location, read once on mount and again when a
 * push says one changed, or that pushes were dropped (NEM-440). Mount it
 * only where the Controller announces `automations`; a reconnect remounts
 * it, which reads both again and catches pushes lost while away. `error` is
 * why the first read failed; a failed re-read keeps what was shown.
 */
export function useHomeTimeAndPlace(): {
    loaded: HomeTimeAndPlace | null
    error: unknown
    setLoaded: Dispatch<SetStateAction<HomeTimeAndPlace | null>>
} {
    const { connection, getHomeTimezone, getHomeLocation } = useController()
    const [loaded, setLoaded] = useState<HomeTimeAndPlace | null>(null)
    const [error, setError] = useState<unknown>(null)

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
        Promise.all([getHomeTimezone(), getHomeLocation()]).then(
            ([timezone, location]) => {
                if (current) setLoaded({ timezone, location })
            },
            (cause) => {
                if (current) setError(cause ?? new Error('Read failed'))
            }
        )
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getHomeTimezone, getHomeLocation])

    return { loaded, error, setLoaded }
}

/** The timezone this browser or phone is in, by its listed name. */
export function deviceTimezone(): string {
    return currentTimezoneName(Intl.DateTimeFormat().resolvedOptions().timeZone)
}

/**
 * The timezone an Owner's form starts from: the one the Home is heading
 * to, or the first time, this device's own (story 49).
 */
export function formTimezone(timezone: HomeTimezone): string {
    return timezone.next?.timezone ?? timezone.timezone ?? deviceTimezone()
}

/** The day a pending timezone change starts, read in that timezone. */
export function effectiveDay(next: NonNullable<HomeTimezone['next']>): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeZone: next.timezone,
    }).format(new Date(next.effectiveFrom))
}

/** A coordinate as a form field shows it; empty when there is none. */
export function coordinateText(value: number | undefined): string {
    return value === undefined ? '' : String(value)
}
