import type { ConvexReactClient } from '@nemu/cloud'
import {
    type AccessClientKeyStore,
    type AccessClientPairing,
    type AccessClientPairingState,
    type BackupKeyStore,
    type CloudBackupApi,
    type CloudBackupConvex,
    type ControllerConnectors,
    ControllerProvider,
    createAccessClientPairing,
    createMemoryBackupKeyStore,
    identifyController,
    type LocalLink,
    type LocalPairingProgress,
    listRestorableCloudBackups,
    type OwnedHomeRestoreResult,
    pairAgainDetail,
    type RelayApi,
    type RestorableCloudBackup,
    readUpdaterStatusAt,
    restoreHomeFromOwnedCloudBackup,
    type UpdateMemoryStore,
    useController,
} from '@nemu/controller'
import {
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    type IdentifyResponse,
} from '@nemu/protocol'
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useState,
    useSyncExternalStore,
} from 'react'

import {
    createHomeNetwork,
    type HomeNetwork,
    type HomeSubnetStore,
    type NetworkReader,
} from '~/lib/home-network'
import {
    identifyUrl,
    type LinkAttempt,
    type LocalAddress,
    type OpenLink,
    openAppLink,
    reachController,
    readUpdaterStatusNear,
    type TypedAddressStore,
} from '~/lib/local-link-reach'
import {
    createLocalLinkSearchLog,
    type LocalLinkSearch,
    type LocalLinkSearchLog,
} from '~/lib/local-link-search'
import type { LanBrowser, LanBrowserOptions } from '~/lib/mdns-browser'
import type { ActiveHomeStore } from '~/lib/secure-credential-store'

export type MobileHome = {
    controllerId: string
    name: string
    address?: string
}

export type JoinKind = 'claim' | 'invitation'

export type LanController =
    | {
          kind: 'registered'
          controllerId: string
          name: string
          host: string
          typed: boolean
          claimable: boolean
      }
    | { kind: 'connecting'; name: string; host: string }

export type FoundControllers = {
    controllers: LanController[]
    unanswered: LinkAttempt[]
}

export type HomeSessionServices = {
    accessClientKeyStore: AccessClientKeyStore
    backupKeyStore?: BackupKeyStore
    cloudBackups?: { convex: CloudBackupConvex; api: CloudBackupApi }
    activeHomeStore: ActiveHomeStore
    homeSubnetStore: HomeSubnetStore
    typedAddressStore: TypedAddressStore
    lastHostStore: TypedAddressStore
    updateMemoryStore?: UpdateMemoryStore
    connectors?: Partial<ControllerConnectors>
    network?: NetworkReader
    identify?: (baseUrl: string) => Promise<IdentifyResponse>
    pairOnLink: (
        home: MobileHome,
        link: LocalLink,
        staging: AccessClientKeyStore,
        progress: LocalPairingProgress
    ) => Promise<void>
    openLink?: OpenLink
    browseLan?: LanBrowser
}

export type HomeRoute = 'loading' | 'select-home' | 'pair' | 'app'

export type HomeRestore = {
    listBackups: () => Promise<RestorableCloudBackup[]>
    restore: (
        backup: RestorableCloudBackup,
        options: { recoveryKey?: string; onStarted?: () => void }
    ) => Promise<OwnedHomeRestoreResult>
    openRestoredHome: (backup: RestorableCloudBackup) => void
}

type HomeSessionValue = {
    homes: MobileHome[] | undefined
    activeHome: MobileHome | null
    paired: boolean
    route: HomeRoute
    selectHome: (controllerId: string) => void
    joinHome: (home: MobileHome, kind: JoinKind) => void
    joining: JoinKind | null
    findControllers: (
        signal?: AbortSignal,
        typed?: string | null
    ) => Promise<FoundControllers>
    typedAddress: string | null
    setTypedAddress: (address: string | null) => void
    linkAttempts: LinkAttempt[]
    localLinkSearch: LocalLinkSearch
    switchHome: () => void
    createPairing: (home: MobileHome) => AccessClientPairing
    completePairing: () => void
    clearPairing: (notice?: string) => void
    pairingNotice: string | null
    homeRestore: HomeRestore | null
}

const HomeSessionContext = createContext<HomeSessionValue | null>(null)

export async function findLanControllers(
    addresses: LocalAddress[],
    identify: (baseUrl: string) => Promise<IdentifyResponse>
): Promise<FoundControllers> {
    const answers = await Promise.allSettled(
        addresses.map((address) => identify(identifyUrl(address.host)))
    )
    const found: FoundControllers = { controllers: [], unanswered: [] }
    const { controllers } = found
    for (const [index, answer] of answers.entries()) {
        const address = addresses[index]
        if (!address) continue
        if (answer.status !== 'fulfilled') {
            found.unanswered.push({
                host: address.host,
                typed: address.typed === true,
                outcome: 'no_answer',
            })
            continue
        }
        const identity = answer.value
        if (!identity.registered) {
            controllers.push({
                kind: 'connecting',
                name: identity.name,
                host: address.host,
            })
            continue
        }
        const { controllerId } = identity
        if (
            controllers.some(
                (c) =>
                    c.kind === 'registered' && c.controllerId === controllerId
            )
        ) {
            continue
        }
        controllers.push({
            kind: 'registered',
            controllerId,
            name: identity.name,
            host: address.host,
            typed: address.typed === true,
            claimable: identity.claimable === true,
        })
    }
    return found
}

async function browse(
    browseLan: LanBrowser | undefined,
    options: LanBrowserOptions
): Promise<LocalAddress[]> {
    if (!browseLan) return []
    return browseLan(options).catch(() => [])
}

type HomeSessionProviderProps = {
    homes: MobileHome[] | undefined
    services: HomeSessionServices
    convex?: ConvexReactClient
    relayApi?: RelayApi
    relayAllowed?: boolean
    children: ReactNode
}

export function HomeSessionProvider({
    homes,
    services,
    convex,
    relayApi,
    relayAllowed = true,
    children,
}: HomeSessionProviderProps) {
    const {
        accessClientKeyStore,
        backupKeyStore,
        cloudBackups,
        activeHomeStore,
        homeSubnetStore,
        typedAddressStore,
        lastHostStore,
        updateMemoryStore,
        connectors,
        network,
        browseLan,
        identify: askWho,
    } = services
    const openLink = services.openLink ?? openAppLink
    const [selectedId, setSelectedId] = useState(() => activeHomeStore.get())
    const [join, setJoin] = useState<{
        home: MobileHome
        kind: JoinKind
    } | null>(null)
    const [pairingChange, setPairingChange] = useState<{
        controllerId: string
        paired: boolean
        notice?: string
    } | null>(null)

    const joined = join && join.home.controllerId === selectedId ? join : null
    const found =
        joined?.home ?? homes?.find((home) => home.controllerId === selectedId)
    const foundName = found?.name
    const [typed, setTyped] = useState<{
        controllerId: string
        address: string | null
    } | null>(null)
    const savedAddress = useMemo(
        () => (selectedId === null ? null : typedAddressStore.get(selectedId)),
        [selectedId, typedAddressStore]
    )
    const foundAddress =
        (typed !== null && typed.controllerId === selectedId
            ? typed.address
            : savedAddress) ?? undefined
    const activeHome = useMemo<MobileHome | null>(
        () =>
            selectedId !== null && foundName !== undefined
                ? {
                      controllerId: selectedId,
                      name: foundName,
                      address: foundAddress,
                  }
                : null,
        [selectedId, foundName, foundAddress]
    )
    const joining = joined?.kind ?? null

    const activeId = activeHome?.controllerId ?? null
    const [stored, setStored] = useState<{
        controllerId: string
        paired: boolean
    } | null>(null)
    useEffect(() => {
        if (!activeId) return
        let live = true
        const settle = (paired: boolean) => {
            if (live) setStored({ controllerId: activeId, paired })
        }
        accessClientKeyStore.load(activeId).then(
            (record) => settle(record !== null),
            () => settle(false)
        )
        return () => {
            live = false
        }
    }, [accessClientKeyStore, activeId])
    const storedPaired =
        stored && stored.controllerId === activeId ? stored.paired : null

    const ownChange =
        activeHome !== null &&
        pairingChange?.controllerId === activeHome.controllerId
            ? pairingChange
            : null
    const paired = ownChange ? ownChange.paired : storedPaired === true
    const pairingNotice =
        ownChange && !ownChange.paired ? (ownChange.notice ?? null) : null

    const route: HomeRoute =
        homes === undefined
            ? 'loading'
            : !activeHome
              ? 'select-home'
              : !ownChange && storedPaired === null
                ? 'loading'
                : paired
                  ? 'app'
                  : 'pair'

    const selectHome = useCallback(
        (controllerId: string) => {
            activeHomeStore.set(controllerId)
            setSelectedId(controllerId)
            setJoin((join) =>
                join?.home.controllerId === controllerId ? join : null
            )
        },
        [activeHomeStore]
    )

    const joinHome = useCallback(
        (home: MobileHome, kind: JoinKind) => {
            if (home.address) {
                typedAddressStore.set(home.controllerId, home.address)
                setTyped({
                    controllerId: home.controllerId,
                    address: home.address,
                })
            }
            setJoin({ home, kind })
            activeHomeStore.set(home.controllerId)
            setSelectedId(home.controllerId)
        },
        [activeHomeStore, typedAddressStore]
    )

    const setTypedAddress = useCallback(
        (address: string | null) => {
            if (!selectedId) return
            if (address) typedAddressStore.set(selectedId, address)
            else typedAddressStore.clear(selectedId)
            setTyped({ controllerId: selectedId, address })
        },
        [selectedId, typedAddressStore]
    )

    const switchHome = useCallback(() => {
        activeHomeStore.clear()
        setSelectedId(null)
        setJoin(null)
    }, [activeHomeStore])

    const completePairing = useCallback(() => {
        if (!selectedId) return
        setPairingChange({ controllerId: selectedId, paired: true })
    }, [selectedId])

    const clearPairing = useCallback(
        (notice?: string) => {
            if (!selectedId) return
            void accessClientKeyStore.clear(selectedId).catch(() => {})
            void backupKeyStore?.clear(selectedId).catch(() => {})
            homeSubnetStore.clear(selectedId)
            setPairingChange({
                controllerId: selectedId,
                paired: false,
                notice,
            })
        },
        [accessClientKeyStore, backupKeyStore, homeSubnetStore, selectedId]
    )

    const identify = useCallback(
        (baseUrl: string) =>
            askWho ? askWho(baseUrl) : identifyController(baseUrl),
        [askWho]
    )

    const findControllers = useCallback(
        async (signal?: AbortSignal, typed?: string | null) => {
            const addresses: LocalAddress[] = [
                ...(typed ? [{ host: typed, typed: true }] : []),
                ...(await browse(browseLan, { signal })).filter(
                    (address) => address.host !== typed
                ),
            ]
            return findLanControllers(addresses, identify)
        },
        [browseLan, identify]
    )

    const [attempts, setAttempts] = useState<{
        controllerId: string
        attempts: LinkAttempt[]
    } | null>(null)
    const linkAttempts =
        attempts && attempts.controllerId === activeId
            ? attempts.attempts
            : NO_ATTEMPTS

    const reachHome = useCallback(
        async (
            home: MobileHome,
            signal: AbortSignal,
            onAttempt?: (attempt: LinkAttempt) => void
        ): Promise<LocalLink> => {
            const { controllerId } = home
            const last = lastHostStore.get(controllerId)
            const known: LocalAddress[] = [
                ...(home.address ? [{ host: home.address, typed: true }] : []),
                ...(last ? [{ host: last }] : []),
            ]
            const reach = async (addresses: LocalAddress[]) => {
                const { link, host } = await reachController({
                    controllerId,
                    addresses,
                    identify,
                    openLink,
                    signal,
                    onAttempt,
                })
                if (last !== host) lastHostStore.set(controllerId, host)
                return link
            }
            if (known.length > 0) {
                try {
                    return await reach(known)
                } catch (error) {
                    if (signal.aborted) throw error
                }
            }
            const tried = new Set(known.map((address) => address.host))
            const found = (
                await browse(browseLan, { signal, controllerId })
            ).filter((address) => !tried.has(address.host))
            return reach(found)
        },
        [browseLan, identify, openLink, lastHostStore]
    )

    const createPairing = useCallback(
        (home: MobileHome) => {
            let tried: LinkAttempt[] = []
            const publish = () =>
                setAttempts({
                    controllerId: home.controllerId,
                    attempts: [...tried],
                })
            return createAccessClientPairing({
                home,
                keyStore: accessClientKeyStore,
                linkTimeoutMs: 15_000,
                openLocalLink: (signal) => {
                    const run: LinkAttempt[] = []
                    tried = run
                    publish()
                    return reachHome(home, signal, (attempt) => {
                        run.push(attempt)
                        if (run === tried) publish()
                    })
                },
                pairOnLocalLink: async (link, staging, progress) => {
                    try {
                        await services.pairOnLink(home, link, staging, progress)
                    } catch (error) {
                        if (isMismatch(error)) {
                            const last = tried.at(-1)
                            if (last) {
                                tried[tried.length - 1] = {
                                    ...last,
                                    outcome: 'wrong_identity',
                                }
                                publish()
                            }
                        }
                        throw error
                    }
                },
            })
        },
        [accessClientKeyStore, reachHome, services]
    )

    const [restoredHomes, setRestoredHomes] = useState<ReadonlySet<string>>(
        () => new Set()
    )
    const restoreTarget = joined?.kind === 'claim' ? activeHome : null
    const homeRestore = useMemo<HomeRestore | null>(() => {
        if (!cloudBackups || !restoreTarget) return null
        const target = restoreTarget
        const keys = backupKeyStore ?? createMemoryBackupKeyStore()
        return {
            listBackups: () => listRestorableCloudBackups(cloudBackups),
            restore: (backup, { recoveryKey, onStarted }) =>
                restoreHomeFromOwnedCloudBackup({
                    backup,
                    controllerId: target.controllerId,
                    openLink: (controllerId, signal) =>
                        reachHome(
                            { ...target, controllerId },
                            signal ?? new AbortController().signal
                        ),
                    convex: cloudBackups.convex,
                    api: cloudBackups.api,
                    backupKeyStore: keys,
                    ...(recoveryKey === undefined ? {} : { recoveryKey }),
                    previousControllerRetired: true,
                    ...(onStarted ? { onStarted } : {}),
                }),
            openRestoredHome: (backup) => {
                const { controllerId } = backup
                const host =
                    target.address ?? lastHostStore.get(target.controllerId)
                if (host) lastHostStore.set(controllerId, host)
                void accessClientKeyStore
                    .load(controllerId)
                    .catch(() => null)
                    .then((record) => {
                        if (record) {
                            setRestoredHomes((homes) =>
                                new Set(homes).add(controllerId)
                            )
                        } else {
                            setPairingChange({
                                controllerId,
                                paired: false,
                                notice: `${backup.homeName} is restored. Pair this phone with it.`,
                            })
                        }
                        selectHome(controllerId)
                    })
            },
        }
    }, [
        accessClientKeyStore,
        backupKeyStore,
        cloudBackups,
        lastHostStore,
        reachHome,
        restoreTarget,
        selectHome,
    ])

    const homeNetwork = useMemo(
        () => createHomeNetwork(homeSubnetStore, activeId, network),
        [homeSubnetStore, activeId, network]
    )
    const homeAddress = activeHome?.address
    const searchLog = useMemo(
        () =>
            createLocalLinkSearchLog((controllerId, signal, onAttempt) =>
                reachHome(
                    { name: '', ...activeHome, controllerId },
                    signal,
                    onAttempt
                )
            ),
        [reachHome, activeHome]
    )
    const localLinkSearch = useSyncExternalStore(
        searchLog.subscribe,
        searchLog.get,
        searchLog.get
    )
    const controllerConnectors = useMemo<Partial<ControllerConnectors>>(
        () => ({
            openLocalLink: ({ controllerId, signal }) =>
                searchLog.open(controllerId, signal),
            readUpdaterStatus: ({ controllerId }) =>
                readUpdaterStatusNear({
                    controllerId,
                    hosts: [lastHostStore.get(controllerId), homeAddress],
                    browseLan: () => browse(browseLan, { controllerId }),
                    read: readUpdaterStatusAt,
                }),
            ...connectors,
            onHomeNetwork: homeNetwork.check,
        }),
        [
            connectors,
            homeNetwork,
            homeAddress,
            lastHostStore,
            browseLan,
            searchLog,
        ]
    )

    const value = useMemo(
        () => ({
            homes,
            activeHome,
            paired,
            route,
            selectHome,
            joinHome,
            joining,
            findControllers,
            typedAddress: activeHome?.address ?? null,
            setTypedAddress,
            linkAttempts,
            localLinkSearch,
            switchHome,
            createPairing,
            completePairing,
            clearPairing,
            pairingNotice,
            homeRestore,
        }),
        [
            homes,
            activeHome,
            paired,
            route,
            selectHome,
            joinHome,
            joining,
            findControllers,
            setTypedAddress,
            linkAttempts,
            localLinkSearch,
            switchHome,
            createPairing,
            completePairing,
            clearPairing,
            pairingNotice,
            homeRestore,
        ]
    )

    return (
        <HomeSessionContext.Provider value={value}>
            <ControllerProvider
                accessClientKeyStore={accessClientKeyStore}
                autoStart={paired}
                backupKeyStore={backupKeyStore}
                connectors={controllerConnectors}
                controllerId={activeHome?.controllerId ?? null}
                convex={convex}
                key={activeHome?.controllerId ?? 'no-home'}
                localLinkTimeoutMs={15_000}
                relayAllowed={relayAllowed}
                relayApi={relayApi}
                updateMemoryStore={updateMemoryStore}
            >
                {activeHome && paired ? (
                    <PairAgainWatcher
                        home={activeHome}
                        onLost={clearPairing}
                        restored={restoredHomes.has(activeHome.controllerId)}
                    />
                ) : null}
                <HomeNetworkWatcher homeNetwork={homeNetwork} />
                <LocalLinkWatcher searchLog={searchLog} />
                {children}
            </ControllerProvider>
        </HomeSessionContext.Provider>
    )
}

const NO_ATTEMPTS: LinkAttempt[] = []

function isMismatch(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === CONTROLLER_ID_MISMATCH_ERROR_CODE
    )
}

function PairAgainWatcher(props: {
    home: MobileHome
    onLost: (notice: string) => void
    restored: boolean
}) {
    const { pairingLoss } = useController()
    const { home, onLost, restored } = props
    useEffect(() => {
        if (pairingLoss?.controllerId !== home.controllerId) return
        onLost(
            restored && pairingLoss.reason === 'unknown_access_client'
                ? `${home.name} was restored from a backup taken before this phone was paired. Pair it again at home.`
                : pairAgainDetail(pairingLoss.reason, {
                      accessClient: 'phone',
                      home: home.name,
                  })
        )
    }, [home, onLost, pairingLoss, restored])
    return null
}

function HomeNetworkWatcher(props: { homeNetwork: HomeNetwork }) {
    const { status } = useController()
    const { homeNetwork } = props
    useEffect(() => {
        if (status.mode !== 'lan') return
        const remember = () => void homeNetwork.remember().catch(() => {})
        remember()
        return homeNetwork.onChange(remember)
    }, [homeNetwork, status.mode])
    return null
}

function LocalLinkWatcher(props: { searchLog: LocalLinkSearchLog }) {
    const { connection } = useController()
    const { searchLog } = props
    useEffect(
        () => connection.subscribeStatus(({ mode }) => searchLog.follow(mode)),
        [connection, searchLog]
    )
    return null
}

export function useHomeSession(): HomeSessionValue {
    const value = useContext(HomeSessionContext)
    if (!value) {
        throw new Error(
            'useHomeSession must be used within HomeSessionProvider'
        )
    }
    return value
}

export function useAccessClientPairing(): {
    home: MobileHome | null
    state: AccessClientPairingState
    pairing: AccessClientPairing | null
} {
    const { activeHome, createPairing } = useHomeSession()
    const pairing = useMemo(
        () => (activeHome ? createPairing(activeHome) : null),
        [activeHome, createPairing]
    )

    useEffect(() => {
        if (!pairing) return
        return () => {
            if (pairing.getState().phase !== 'paired') pairing.cancel()
        }
    }, [pairing])

    const subscribe = useCallback(
        (onChange: () => void) => pairing?.subscribe(onChange) ?? (() => {}),
        [pairing]
    )
    const state = useSyncExternalStore(
        subscribe,
        () => pairing?.getState() ?? IDLE,
        () => pairing?.getState() ?? IDLE
    )

    return { home: activeHome, state, pairing }
}

const IDLE: AccessClientPairingState = { phase: 'idle' }
