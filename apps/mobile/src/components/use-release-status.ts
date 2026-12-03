import { useController } from '@nemu/controller'
import type { LocalReleaseStatus, UpdateStatusResponse } from '@nemu/protocol'
import { useEffect, useState } from 'react'
import { errorMessage, isConnected } from '~/lib/connection'

/**
 * `installed` arrives first, from the local Release status. `release` also
 * says whether a newer Release is available, and waits for the channel
 * manifest. A Controller that predates the local Release status fills both
 * at once.
 */
export function useReleaseStatus(): {
    installed: LocalReleaseStatus | null
    release: UpdateStatusResponse | null
    error: string | null
} {
    const { status, getReleaseStatus } = useController()
    const live = isConnected(status)
    const [installed, setInstalled] = useState<LocalReleaseStatus | null>(null)
    const [release, setRelease] = useState<UpdateStatusResponse | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        if (!live) return
        let current = true
        getReleaseStatus({
            onLocalStatus: (local) => {
                if (!current) return
                setInstalled(local)
                setRelease(null)
                setError(null)
            },
        }).then(
            (read) => {
                if (!current) return
                setInstalled(read)
                setRelease(read)
                setError(null)
            },
            (cause: unknown) => {
                if (!current) return
                setError(
                    errorMessage(cause, 'Could not read the installed Release')
                )
            }
        )
        return () => {
            current = false
        }
    }, [live, getReleaseStatus, status.mode])

    return { installed, release, error }
}
