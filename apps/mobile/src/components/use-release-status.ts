import { useController } from '@nemu/controller'
import type { LocalReleaseStatus, UpdateStatusResponse } from '@nemu/protocol'
import { useEffect, useState } from 'react'
import { errorMessage, isConnected } from '~/lib/connection'

/**
 * The Release status, read in two steps: the installed Release first, from
 * the local Release status, then whether a newer Release is available,
 * which waits for the channel manifest. A Controller that predates the
 * local Release status skips `checking`.
 */
export type ReleaseRead =
    | { kind: 'reading' }
    | { kind: 'checking'; installed: LocalReleaseStatus }
    | { kind: 'read'; release: UpdateStatusResponse }
    | { kind: 'error'; message: string }

export function useReleaseStatus(): ReleaseRead {
    const { status, getReleaseStatus } = useController()
    const live = isConnected(status)
    const [read, setRead] = useState<ReleaseRead>({ kind: 'reading' })

    useEffect(() => {
        if (!live) return
        let current = true
        getReleaseStatus({
            onLocalStatus: (installed) => {
                if (current) setRead({ kind: 'checking', installed })
            },
        }).then(
            (release) => {
                if (current) setRead({ kind: 'read', release })
            },
            (cause: unknown) => {
                if (!current) return
                setRead({
                    kind: 'error',
                    message: errorMessage(
                        cause,
                        'Could not read the installed Release'
                    ),
                })
            }
        )
        return () => {
            current = false
        }
    }, [live, getReleaseStatus, status.mode])

    return read
}
