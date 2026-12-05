import { useController } from '@nemu/controller'
import type { HomeLocation, HomeTimezone } from '@nemu/protocol'
import { type Dispatch, type SetStateAction, useEffect, useState } from 'react'

import { errorMessage } from '~/lib/connection'

export type HomeTimeAndPlaceValues = {
    timezone: HomeTimezone
    location: HomeLocation | null
}

/**
 * The Home timezone and Home location (NEM-415), read once on mount and
 * again when another client's change is pushed. Mount it only where the
 * Controller announces `automations`; a reconnect remounts it, which reads
 * both again and catches pushes lost while away.
 */
export function useHomeTimeAndPlace(): {
    loaded: HomeTimeAndPlaceValues | null
    error: string | null
    setLoaded: Dispatch<SetStateAction<HomeTimeAndPlaceValues | null>>
} {
    const { connection, getHomeTimezone, getHomeLocation } = useController()
    const [loaded, setLoaded] = useState<HomeTimeAndPlaceValues | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let current = true
        const update = (change: Partial<HomeTimeAndPlaceValues>) => {
            if (current) setLoaded((was) => (was ? { ...was, ...change } : was))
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
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getHomeTimezone, getHomeLocation])

    useEffect(() => {
        let current = true
        Promise.all([getHomeTimezone(), getHomeLocation()]).then(
            ([timezone, location]) => {
                if (current) setLoaded({ timezone, location })
            },
            (cause) => {
                if (current)
                    setError(
                        errorMessage(cause, 'Could not read the Home settings.')
                    )
            }
        )
        return () => {
            current = false
        }
    }, [getHomeTimezone, getHomeLocation])

    return { loaded, error, setLoaded }
}
