import type {
    ControllerNetwork,
    ControllerWifiNetwork,
    JoinControllerWifiRequest,
    WifiChange,
} from '@nemu/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SignedRefusal } from './access-client-keys.ts'
import { useController, useControllerSession } from './provider.tsx'
import {
    type FollowedWifiChange,
    followWifiChange,
    type WifiRollBack,
    withEndedChange,
} from './wifi-change.ts'

export * from './wifi-change.ts'

export type ControllerNetworkView = {
    network: ControllerNetwork | null
    error: unknown
    reload: () => void
    change: FollowedWifiChange | null
    rolledBack: WifiRollBack | null
    dismissRolledBack: () => void
    join: (request: JoinControllerWifiRequest) => Promise<void>
    forget: () => Promise<void>
}

const REFRESH_MS = 5_000

export function useControllerNetwork({
    onScreen = true,
}: {
    onScreen?: boolean
} = {}): ControllerNetworkView {
    const { connection, status } = useController()
    const confirms = useControllerSession()?.role === 'owner'
    const live = status.mode === 'lan' || status.mode === 'relay'
    const [read, setRead] = useState<{
        network: ControllerNetwork
        at: number
    } | null>(null)
    const [error, setError] = useState<unknown>(null)
    const [silent, setSilent] = useState(false)
    const [following, setFollowing] = useState(false)
    const [dismissed, setDismissed] = useState<string | null>(null)
    const [now, setNow] = useState(() => Date.now())
    const watched = useRef<WifiChange | null>(null)
    const latestRead = useRef<object | null>(null)

    const take = useCallback((network: ControllerNetwork) => {
        latestRead.current = null
        const change = network.available ? network.change : null
        const ended = withEndedChange(watched.current, network)
        setRead({ network: ended, at: Date.now() })
        setNow(Date.now())
        if (ended === network) watched.current = change
        setSilent(false)
        setError(null)
        setFollowing(change !== null)
    }, [])

    const refresh = useCallback(() => {
        const own = {}
        latestRead.current = own
        connection.getControllerNetwork().then(
            (network) => {
                if (latestRead.current === own) take(network)
            },
            (cause) => {
                if (latestRead.current === own) {
                    latestRead.current = null
                    setError(cause ?? new Error('Read failed'))
                }
            }
        )
    }, [connection, take])
    const reload = useCallback(() => {
        setError(null)
        refresh()
    }, [refresh])

    const managed = read?.network.available !== false
    useEffect(() => {
        if (!live || following || !onScreen) return
        reload()
        return () => {
            latestRead.current = null
        }
    }, [live, status.mode, following, onScreen, reload])

    useEffect(() => {
        if (!live || following || !onScreen || !managed) return
        const again = setInterval(() => {
            if (latestRead.current === null) refresh()
        }, REFRESH_MS)
        return () => clearInterval(again)
    }, [live, following, onScreen, managed, refresh])

    useEffect(() => {
        if (!following) return
        const stop = new AbortController()
        void followWifiChange({
            connection,
            confirms,
            onNetwork: take,
            onSilence: () => setSilent(true),
            signal: stop.signal,
        })
        const tick = setInterval(() => setNow(Date.now()), 1_000)
        return () => {
            stop.abort()
            clearInterval(tick)
        }
    }, [connection, confirms, following, take])

    const join = useCallback(
        async (request: JoinControllerWifiRequest) => {
            try {
                take(await connection.joinControllerWifi(request))
            } catch (cause) {
                if (!(cause instanceof SignedRefusal)) setFollowing(true)
                throw cause
            }
        },
        [connection, take]
    )
    const forget = useCallback(async () => {
        take(await connection.forgetControllerWifi())
    }, [connection, take])

    const network = read?.network ?? null
    const change = network?.available ? network.change : null
    const last = network?.available ? network.lastChange : null
    const elapsed = read ? Math.floor((now - read.at) / 1_000) : 0
    return {
        network,
        error,
        reload,
        change: change && {
            ...change,
            secondsLeft: Math.max(0, change.secondsLeft - elapsed),
            silent,
            overRelay: status.mode === 'relay',
        },
        rolledBack:
            last?.outcome === 'rolledBack' && last.id !== dismissed
                ? last
                : null,
        dismissRolledBack: useCallback(
            () => setDismissed(last?.id ?? null),
            [last?.id]
        ),
        join,
        forget,
    }
}

export type ControllerWifiScan = {
    networks: ControllerWifiNetwork[] | null
    scanning: boolean
    error: unknown
    scan: () => void
}

export function useControllerWifiScan(): ControllerWifiScan {
    const { connection } = useController()
    const [networks, setNetworks] = useState<ControllerWifiNetwork[] | null>(
        null
    )
    const [scanning, setScanning] = useState(true)
    const [error, setError] = useState<unknown>(null)
    const latest = useRef<object | null>(null)
    const scan = useCallback(() => {
        const own = {}
        latest.current = own
        setScanning(true)
        setError(null)
        connection
            .listControllerWifiNetworks()
            .then(
                (found) => {
                    if (latest.current === own) setNetworks(found)
                },
                (cause) => {
                    if (latest.current === own) {
                        setError(cause ?? new Error('Scan failed'))
                    }
                }
            )
            .finally(() => {
                if (latest.current === own) setScanning(false)
            })
    }, [connection])
    useEffect(() => {
        scan()
        return () => {
            latest.current = null
        }
    }, [scan])
    return { networks, scanning, error, scan }
}
