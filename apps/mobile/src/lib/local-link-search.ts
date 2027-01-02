import type { LocalLink } from '@nemu/controller'
import type { ConnectionStatus } from '@nemu/protocol'

import type { LinkAttempt } from '~/lib/local-link-reach'

export type LocalLinkSearch =
    | { kind: 'none' }
    | { kind: 'failed'; attempts: LinkAttempt[] }
    | { kind: 'connected'; savedAddressFailure: LinkAttempt | null }

export type LocalLinkSearchLog = {
    get: () => LocalLinkSearch
    subscribe: (listener: () => void) => () => void
    open: (controllerId: string, signal: AbortSignal) => Promise<LocalLink>
    follow: (mode: ConnectionStatus['mode']) => void
}

type Run = { attempts: LinkAttempt[]; ended: boolean }

const NONE: LocalLinkSearch = { kind: 'none' }

export function createLocalLinkSearchLog(
    reach: (
        controllerId: string,
        signal: AbortSignal,
        onAttempt: (attempt: LinkAttempt) => void
    ) => Promise<LocalLink>
): LocalLinkSearchLog {
    const listeners = new Set<() => void>()
    let search = NONE
    let latest: Run | null = null
    let mode: ConnectionStatus['mode'] = 'probing'

    const publish = (next: LocalLinkSearch) => {
        search = next
        for (const listener of listeners) listener()
    }

    const settle = () => {
        if (!latest?.ended || mode === 'probing' || mode === 'lan') return
        const attempts = latest.attempts.map(withoutLink)
        latest = null
        publish({ kind: 'failed', attempts })
    }

    return {
        get: () => search,
        subscribe(listener) {
            listeners.add(listener)
            return () => {
                listeners.delete(listener)
            }
        },
        async open(controllerId, signal) {
            const run: Run = { attempts: [], ended: false }
            latest = run
            const end = () => {
                run.ended = true
                settle()
            }
            try {
                const link = await reach(controllerId, signal, (attempt) =>
                    run.attempts.push(attempt)
                )
                link.closed.addEventListener('abort', end, { once: true })
                return link
            } catch (error) {
                end()
                throw error
            }
        },
        follow(next) {
            mode = next
            if (mode === 'lan') {
                const savedAddressFailure =
                    latest?.attempts.find(
                        ({ typed, outcome }) => typed && outcome !== 'connected'
                    ) ?? null
                latest = null
                publish({ kind: 'connected', savedAddressFailure })
                return
            }
            if (search.kind === 'connected') publish(NONE)
            settle()
        },
    }
}

function withoutLink(attempt: LinkAttempt): LinkAttempt {
    return attempt.outcome === 'connected'
        ? { ...attempt, outcome: 'unfinished' }
        : attempt
}
