import type { ConvexReactClient } from '@nemu/cloud'
import {
    type AccessClientKeyStore,
    type AccessClientPairing,
    type AccessClientPairingState,
    type ControllerConnectors,
    ControllerProvider,
    createAccessClientPairing,
    identifyController,
    type LocalPairingProgress,
    lanDiscoveryCandidates,
    lanUrlsFromHostnames,
    type PairAgainReason,
    type RelayApi,
    type UpdateMemoryStore,
    useController,
} from '@nemu/controller'
import type { IdentifyResponse } from '@nemu/protocol'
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
import type { LanBrowser } from '~/lib/mdns-browser'
import type { ActiveHomeStore } from '~/lib/secure-credential-store'

/**
 * A Home this phone can pair with: one the Account holds a Membership in
 * (from `controllers.listMine`), one it is invited to, or a new Controller
 * it is claiming.
 */
export type MobileHome = {
    controllerId: string
    name: string
    lanHostname?: string
    /** Where the Controller answered on this network, when the phone found it. */
    baseUrl?: string
}

/** How this phone is joining a Home it holds no Membership in yet. */
export type JoinKind = 'claim' | 'invitation'

/** A Controller that answered on this network, by its own identity. */
export type LanController =
    | {
          kind: 'registered'
          controllerId: string
          name: string
          baseUrl: string
          /** Whether it accepts a First-Owner claim now. */
          claimable: boolean
      }
    /** Not registered with Nemu cloud yet, so it shows no ID (ADR-0041). */
    | { kind: 'connecting'; name: string; baseUrl: string }

/**
 * Everything the Home session needs from the platform and the cloud.
 * Tests replace these with a fake Controller and in-memory stores.
 */
export type HomeSessionServices = {
    /** This phone's Access Client keys, one record per Home. */
    accessClientKeyStore: AccessClientKeyStore
    activeHomeStore: ActiveHomeStore
    homeSubnetStore: HomeSubnetStore
    /** The last Update seen per Home, kept across app restarts. */
    updateMemoryStore?: UpdateMemoryStore
    /** Override Controller network access (tests only). */
    connectors?: Partial<ControllerConnectors>
    /** This phone's network state; expo-network by default. */
    network?: NetworkReader
    /**
     * Local pairing on the home network (`pairLocally` with `keyStore:
     * staging` and `progress`). The Controller decides whether this pairs a
     * Member's new phone (after an approval), accepts an Invitation or makes
     * the first Owner of a new Controller.
     */
    pairOnLan: (
        home: MobileHome,
        baseUrl: string,
        staging: AccessClientKeyStore,
        progress: LocalPairingProgress
    ) => Promise<void>
    /**
     * mDNS browsing for Controllers on this network. Without it, the phone
     * looks only at the fixed LAN addresses.
     */
    browseLan?: LanBrowser
}

export type HomeRoute = 'loading' | 'select-home' | 'pair' | 'app'

type HomeSessionValue = {
    homes: MobileHome[] | undefined
    activeHome: MobileHome | null
    paired: boolean
    route: HomeRoute
    selectHome: (controllerId: string) => void
    /**
     * Pair with a Home this Account holds no Membership in yet: claim a new
     * Controller, or accept an Invitation. The Controller decides.
     */
    joinHome: (home: MobileHome, kind: JoinKind) => void
    /** How the active Home is being joined, or null for a Membership. */
    joining: JoinKind | null
    /**
     * Every Controller that answers on this network, once each, by
     * `controllerId`, in the order they were found.
     */
    findControllers: (signal?: AbortSignal) => Promise<LanController[]>
    /** Return to Home selection. Credentials stay with their Home. */
    switchHome: () => void
    createPairing: (home: MobileHome) => AccessClientPairing
    /** Called after the person acknowledges a successful pairing. */
    completePairing: () => void
    /**
     * Drop this phone's Access Client keys for the active Home only. Does not
     * revoke on the Controller: Settings offers it on its own only as
     * "Remove this phone" when the Controller is unreachable, and after
     * the Controller has confirmed a revocation or a Leave. `notice` is
     * shown on the pairing screen that follows.
     */
    clearPairing: (notice?: string) => void
    /** Why this Home's pairing was cleared, when the phone should say so. */
    pairingNotice: string | null
}

const HomeSessionContext = createContext<HomeSessionValue | null>(null)

export function lanCandidatesForHome(
    home: MobileHome | null,
    found: string[] = []
): string[] {
    if (!home) return []
    return lanDiscoveryCandidates([
        ...(home.baseUrl ? [home.baseUrl] : []),
        ...lanUrlsFromHostnames([home.lanHostname]),
        ...found,
    ])
}

/**
 * Asks every address who it is and keeps one entry per `controllerId`, so
 * the person picks a Controller by its identity, never by whichever
 * address answered first (ADR-0008). A Controller still connecting has no
 * ID yet, so it is listed once per address.
 */
export async function findLanControllers(
    candidates: string[],
    identify: (baseUrl: string) => Promise<IdentifyResponse>
): Promise<LanController[]> {
    const answers = await Promise.allSettled(
        candidates.map((baseUrl) => identify(baseUrl))
    )
    const controllers: LanController[] = []
    for (const [index, answer] of answers.entries()) {
        if (answer.status !== 'fulfilled') continue
        const identity = answer.value
        const baseUrl = (candidates[index] ?? '').replace(/\/$/, '')
        if (!identity.registered) {
            controllers.push({
                kind: 'connecting',
                name: identity.name,
                baseUrl,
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
            baseUrl,
            claimable: identity.claimable === true,
        })
    }
    return controllers
}

type HomeSessionProviderProps = {
    /** `undefined` while the Home list is loading. */
    homes: MobileHome[] | undefined
    services: HomeSessionServices
    convex?: ConvexReactClient
    relayApi?: RelayApi
    relayAllowed?: boolean
    children: ReactNode
}

/**
 * Holds the active Home for this installation and scopes the shared
 * ControllerProvider to it: LAN discovery, Relay routing, and the Access
 * Client credential all belong to the selected Home (ADR-0008).
 */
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
        activeHomeStore,
        homeSubnetStore,
        updateMemoryStore,
        connectors,
        network,
    } = services
    const [selectedId, setSelectedId] = useState(() => activeHomeStore.get())
    // A Home being claimed or joined by Invitation. It is not in the Home
    // list until the Controller records the Membership in Convex.
    const [join, setJoin] = useState<{
        home: MobileHome
        kind: JoinKind
    } | null>(null)
    // This session's own pairing change, which outranks the stored read.
    const [pairingChange, setPairingChange] = useState<{
        controllerId: string
        paired: boolean
        notice?: string
    } | null>(null)

    // Keep one object per Home value. The Home list reloads when pairing
    // records its Membership, and a new object would restart that pairing.
    // A Home being joined keeps the values it was joined with, so the
    // Membership appearing in the list mid-pairing does not restart it.
    const joined = join && join.home.controllerId === selectedId ? join : null
    const found =
        joined?.home ?? homes?.find((home) => home.controllerId === selectedId)
    const foundName = found?.name
    const foundLanHostname = found?.lanHostname
    const foundBaseUrl = found?.baseUrl
    const activeHome = useMemo<MobileHome | null>(
        () =>
            selectedId !== null && foundName !== undefined
                ? {
                      controllerId: selectedId,
                      name: foundName,
                      lanHostname: foundLanHostname,
                      baseUrl: foundBaseUrl,
                  }
                : null,
        [selectedId, foundName, foundLanHostname, foundBaseUrl]
    )
    const joining = joined?.kind ?? null

    // Whether this phone holds keys for the active Home. Only keys count: a
    // bearer-token credential from before them is not paired.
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
        },
        [activeHomeStore]
    )

    const joinHome = useCallback(
        (home: MobileHome, kind: JoinKind) => {
            setJoin({ home, kind })
            activeHomeStore.set(home.controllerId)
            setSelectedId(home.controllerId)
        },
        [activeHomeStore]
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
            homeSubnetStore.clear(selectedId)
            setPairingChange({
                controllerId: selectedId,
                paired: false,
                notice,
            })
        },
        [accessClientKeyStore, homeSubnetStore, selectedId]
    )

    const identify = useCallback(
        (baseUrl: string) =>
            connectors?.identify
                ? connectors.identify(baseUrl)
                : identifyController(baseUrl),
        [connectors]
    )
    const { browseLan } = services

    const findControllers = useCallback(
        async (signal?: AbortSignal) => {
            const found = (await browseLan?.({ signal })) ?? []
            // mDNS finds nothing without the native module or a local
            // network permission, so the Account's known Home addresses and
            // `nemu.local` (from `lanDiscoveryCandidates`) are asked too.
            const known = (homes ?? []).flatMap((home) => [
                ...(home.baseUrl ? [home.baseUrl] : []),
                ...lanUrlsFromHostnames([home.lanHostname]),
            ])
            return findLanControllers(
                lanDiscoveryCandidates([...found, ...known]),
                identify
            )
        },
        [browseLan, homes, identify]
    )

    const createPairing = useCallback(
        (home: MobileHome) =>
            withLanBrowsing(browseLan, (found) =>
                createAccessClientPairing({
                    home,
                    lanCandidates: lanCandidatesForHome(home, found),
                    keyStore: accessClientKeyStore,
                    identify,
                    pairOnLan: (baseUrl, staging, progress) =>
                        services.pairOnLan(home, baseUrl, staging, progress),
                })
            ),
        [accessClientKeyStore, browseLan, identify, services]
    )

    const homeNetwork = useMemo(
        () => createHomeNetwork(homeSubnetStore, activeId, network),
        [homeSubnetStore, activeId, network]
    )
    const controllerConnectors = useMemo(
        () => ({ ...connectors, onHomeNetwork: homeNetwork.check }),
        [connectors, homeNetwork]
    )
    const lanCandidates = useMemo(
        () => lanCandidatesForHome(activeHome),
        [activeHome]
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
            switchHome,
            createPairing,
            completePairing,
            clearPairing,
            pairingNotice,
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
            switchHome,
            createPairing,
            completePairing,
            clearPairing,
            pairingNotice,
        ]
    )

    return (
        <HomeSessionContext.Provider value={value}>
            <ControllerProvider
                accessClientKeyStore={accessClientKeyStore}
                // A new Home gets a new connection; nothing carries over.
                autoStart={paired}
                connectors={controllerConnectors}
                controllerId={activeHome?.controllerId ?? null}
                convex={convex}
                key={activeHome?.controllerId ?? 'no-home'}
                lanCandidates={lanCandidates}
                relayAllowed={relayAllowed}
                relayApi={relayApi}
                updateMemoryStore={updateMemoryStore}
            >
                {activeHome && paired ? (
                    <PairAgainWatcher home={activeHome} onLost={clearPairing} />
                ) : null}
                <HomeNetworkWatcher homeNetwork={homeNetwork} />
                {children}
            </ControllerProvider>
        </HomeSessionContext.Provider>
    )
}

/**
 * Pairing that first browses mDNS, so the Controller is looked for at every
 * address that answers on this network as well as the fixed ones. Each
 * start browses again and pairs with a fresh run; cancel stops both.
 */
function withLanBrowsing(
    browseLan: LanBrowser | undefined,
    create: (found: string[]) => AccessClientPairing
): AccessClientPairing {
    if (!browseLan) return create([])
    const listeners = new Set<(state: AccessClientPairingState) => void>()
    let state: AccessClientPairingState = { phase: 'idle' }
    let attempt = 0
    let abort: AbortController | null = null
    let inner: {
        pairing: AccessClientPairing
        unsubscribe: () => void
    } | null = null

    const set = (next: AccessClientPairingState) => {
        state = next
        for (const listener of listeners) listener(next)
    }

    const drop = () => {
        inner?.unsubscribe()
        inner = null
    }

    async function start(): Promise<void> {
        const id = ++attempt
        abort?.abort()
        drop()
        const controller = new AbortController()
        abort = controller
        set({ phase: 'discovering' })
        const found = await (browseLan as LanBrowser)({
            signal: controller.signal,
        }).catch(() => [])
        if (id !== attempt) return
        const pairing = create(found)
        const unsubscribe = pairing.subscribe((next) => {
            if (id === attempt && next.phase !== 'idle') set(next)
        })
        inner = { pairing, unsubscribe }
        await pairing.start()
    }

    return {
        getState: () => state,
        subscribe(listener) {
            listeners.add(listener)
            listener(state)
            return () => {
                listeners.delete(listener)
            }
        },
        start,
        cancel() {
            if (state.phase === 'paired') return
            attempt += 1
            abort?.abort()
            abort = null
            inner?.pairing.cancel()
            drop()
            set({ phase: 'cancelled' })
        },
        retry: () => start(),
    }
}

/** What each reason to pair again tells the person, for every reason. */
const PAIR_AGAIN_NOTICES: Record<
    PairAgainReason,
    (homeName: string) => string
> = {
    not_paired: (homeName) =>
        `This phone’s keys for ${homeName} are gone. Pair it again at home.`,
    bearer_token_retired: (homeName) =>
        `Nemu now pairs each phone with its own keys. Pair this phone again at home to keep using ${homeName}.`,
    unknown_access_client: (homeName) =>
        `This phone no longer has access to ${homeName}. It may have been removed. Pair it again at home.`,
    tombstoned_access_client: (homeName) =>
        `This phone was removed from ${homeName}. Pair it again at home.`,
    membership_ended: (homeName) =>
        `You are no longer a Member of ${homeName}. Ask an Owner for a new Invitation.`,
}

export function pairAgainNotice(
    reason: PairAgainReason,
    homeName: string
): string {
    return PAIR_AGAIN_NOTICES[reason](homeName)
}

/**
 * Sends the person to pairing, with the reason, when the Controller says
 * this phone must pair again: its keys are lost, or it was revoked.
 */
function PairAgainWatcher(props: {
    home: MobileHome
    onLost: (notice: string) => void
}) {
    const { pairingLoss } = useController()
    const { home, onLost } = props
    useEffect(() => {
        if (pairingLoss?.controllerId !== home.controllerId) return
        onLost(pairAgainNotice(pairingLoss.reason, home.name))
    }, [home, onLost, pairingLoss])
    return null
}

/** Remembers this phone's subnet while the Controller answers over LAN. */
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

export function useHomeSession(): HomeSessionValue {
    const value = useContext(HomeSessionContext)
    if (!value) {
        throw new Error(
            'useHomeSession must be used within HomeSessionProvider'
        )
    }
    return value
}

/**
 * Pairing for the active Home. The session is cancelled when the screen
 * unmounts so late results are never stored.
 */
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
