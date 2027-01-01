import type {
    LocalReleaseStatus,
    OsUpdateResult,
    UpdateStatusResponse,
} from '@nemu/protocol'
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react'
import {
    type AttentionDismissalStore,
    MAX_ATTENTION_DISMISSALS,
} from './attention-banners.ts'
import type { FollowedUpdate } from './followed-update.ts'
import { useController } from './provider.tsx'
import {
    isShownOsUpdate,
    type OsUpdateView,
    osUpdateView,
} from './update-copy.ts'

export type ReleaseRead =
    | { kind: 'reading' }
    | { kind: 'checking'; installed: LocalReleaseStatus }
    | { kind: 'read'; installed: UpdateStatusResponse }
    | { kind: 'error'; error: unknown }

export type FellBack = Extract<OsUpdateResult, { outcome: 'fellBack' }>

export type Updates = {
    read: ReleaseRead
    refresh: () => Promise<void>
    lastOsResult: OsUpdateResult | null
    fallback: FellBack | null
    dismissFallback: () => void
}

const UpdatesContext = createContext<Updates | null>(null)

const SETTLED: ReadonlySet<FollowedUpdate['phase']> = new Set([
    'idle',
    'finished',
    'osFinished',
])

export function UpdatesProvider({
    dismissals,
    children,
}: {
    dismissals: AttentionDismissalStore
    children: ReactNode
}) {
    const { connection, status, followedUpdate, getReleaseStatus } =
        useController()
    const live = status.mode === 'lan' || status.mode === 'relay'
    const settled = SETTLED.has(followedUpdate.phase)
        ? followedUpdate.phase
        : null
    const [read, setRead] = useState<ReleaseRead>({ kind: 'reading' })
    const [readOsResult, setReadOsResult] = useState<OsUpdateResult | null>(
        null
    )
    const [dismissed, setDismissed] = useState(() => dismissals.load())
    const latest = useRef(0)

    useEffect(() => setDismissed(dismissals.load()), [dismissals])

    useEffect(() => {
        latest.current += 1
        setRead({ kind: 'reading' })
        setReadOsResult(null)
    }, [connection])

    const refresh = useCallback(async () => {
        latest.current += 1
        const own = latest.current
        const show = (next: ReleaseRead) => {
            if (own !== latest.current) return
            setRead(next)
            if ('installed' in next) {
                setReadOsResult(next.installed.os?.lastUpdateResult ?? null)
            }
        }
        try {
            const installed = await getReleaseStatus({
                onLocalStatus: (local) =>
                    show({ kind: 'checking', installed: local }),
            })
            show({ kind: 'read', installed })
        } catch (error) {
            show({ kind: 'error', error })
        }
    }, [getReleaseStatus])

    useEffect(() => {
        if (live && settled) void refresh()
    }, [live, refresh, settled, status.mode])

    const osUpdateRuns = followedUpdate.phase === 'osUpdating'
    useEffect(() => {
        if (osUpdateRuns) setReadOsResult(null)
    }, [osUpdateRuns])

    const followedOsResult =
        followedUpdate.phase === 'osFinished' ? followedUpdate.result : null
    const lastOsResult = osUpdateRuns
        ? null
        : laterResult(followedOsResult, readOsResult)
    const fallback =
        lastOsResult?.outcome === 'fellBack' &&
        !dismissed.includes(lastOsResult.finishedAt)
            ? lastOsResult
            : null
    const finishedAt = fallback?.finishedAt

    const dismissFallback = useCallback(() => {
        if (finishedAt === undefined) return
        const next = [...dismissals.load(), finishedAt].slice(
            -MAX_ATTENTION_DISMISSALS
        )
        dismissals.save(next)
        setDismissed(next)
    }, [dismissals, finishedAt])

    const value = useMemo(
        () => ({ read, refresh, lastOsResult, fallback, dismissFallback }),
        [read, refresh, lastOsResult, fallback, dismissFallback]
    )
    return <UpdatesContext value={value}>{children}</UpdatesContext>
}

function laterResult(
    followed: OsUpdateResult | null,
    read: OsUpdateResult | null
): OsUpdateResult | null {
    if (!followed || !read) return followed ?? read
    return Date.parse(read.finishedAt) > Date.parse(followed.finishedAt)
        ? read
        : followed
}

export function useUpdates(): Updates {
    const updates = useContext(UpdatesContext)
    if (!updates) {
        throw new Error('useUpdates must be used within an UpdatesProvider')
    }
    return updates
}

export function useOsUpdatingPage(): {
    view: OsUpdateView
    leave: (() => void) | null
} | null {
    const { followedUpdate } = useController()
    const view = isShownOsUpdate(followedUpdate)
        ? osUpdateView(followedUpdate)
        : null
    const [left, setLeft] = useState<OsUpdateView['leavable']>(null)
    const leavable = view?.leavable ?? null

    useEffect(() => {
        if (leavable === null) setLeft(null)
    }, [leavable])

    if (!view || (leavable !== null && leavable === left)) return null
    return { view, leave: leavable && (() => setLeft(leavable)) }
}
