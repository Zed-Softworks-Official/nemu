import { useController } from '@nemu/controller'
import type { UpdateStatusResponse } from '@nemu/protocol'
import { useEffect, useState } from 'react'
import { errorMessage, isConnected } from '~/lib/connection'

export function useReleaseStatus(): {
    release: UpdateStatusResponse | null
    error: string | null
} {
    const { status, getReleaseStatus } = useController()
    const live = isConnected(status)
    const [release, setRelease] = useState<UpdateStatusResponse | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        if (!live) return
        let current = true
        getReleaseStatus().then(
            (read) => {
                if (!current) return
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

    return { release, error }
}
