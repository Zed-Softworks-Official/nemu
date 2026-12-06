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
    type PairAgainReason,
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
    /**
     * The Controller's IP address the person typed, for a network that
     * blocks mDNS. It stays on this phone.
     */
    address?: string
}

/** How this phone is joining a Home it holds no Membership in yet. */
export type JoinKind = 'claim' | 'invitation'

/** A Controller that answered on this network, by its own identity. */
export type LanController =
    | {
          kind: 'registered'
          controllerId: string
          name: string
          /** Where it answered: an IP address or an mDNS host name. */
          host: string
          /** The person typed this address. */
          typed: boolean
          /** Whether it accepts a First-Owner claim now. */
          claimable: boolean
      }
    /** Not registered with Nemu cloud yet, so it shows no ID (ADR-0041). */
    | { kind: 'connecting'; name: string; host: string }

/** What a search of this network found, and where nothing answered. */
export type FoundControllers = {
    controllers: LanController[]
    /** Each address searched where no Controller answered. */
    unanswered: LinkAttempt[]
}

/**
 * Everything the Home session needs from the platform and the cloud.
 * Tests replace these with a fake Controller and in-memory stores.
 */
export type HomeSessionServices = {
    /** This phone's Access Client keys, one record per Home. */
    accessClientKeyStore: AccessClientKeyStore
    /** This phone's copy of each Home's Backup key, while an Owner there. */
    backupKeyStore?: BackupKeyStore
    /**
     * Convex's Cloud backups (`api.cloudBackups`), for Restore a Home onto
     * new hardware. Without it, the phone offers no restore.
     */
    cloudBackups?: { convex: CloudBackupConvex; api: CloudBackupApi }
    activeHomeStore: ActiveHomeStore
    homeSubnetStore: HomeSubnetStore
    /** The IP address typed for each Home, kept only on this phone. */
    typedAddressStore: TypedAddressStore
    /**
     * Where each Home's Local link last opened, kept on this phone so the
     * Updater can be read there after a restart while Core is down.
     */
    lastHostStore: TypedAddressStore
    updateMemoryStore?: UpdateMemoryStore
    /** Override Controller network access (tests only). */
    connectors?: Partial<ControllerConnectors>
    /** This phone's network state; expo-network by default. */
    network?: NetworkReader
    /**
     * Asks the Controller at a URL who it is; `identifyController` by
     * default.
     */
    identify?: (baseUrl: string) => Promise<IdentifyResponse>
    /**
     * Pairing on a Local link to the Home's Controller
     * (`pairOverLocalLink` with `keyStore: staging` and `progress`). The
     * Controller decides whether this pairs a Member's new phone (after an
     * approval), accepts an Invitation or makes the first Owner of a new
     * Controller.
     */
    pairOnLink: (
        home: MobileHome,
        link: LocalLink,
        staging: AccessClientKeyStore,
        progress: LocalPairingProgress
    ) => Promise<void>
    /** Opens the WebSocket Local link at a URL; `openWebSocketLink` by default. */
    openLink?: OpenLink
    /**
     * mDNS browsing for Controllers on this network. Without it, the phone
     * looks only at the address the person typed.
     */
    browseLan?: LanBrowser
}

export type HomeRoute = 'loading' | 'select-home' | 'pair' | 'app'

/**
 * Restore a Home onto the Controller being claimed, instead of claiming it
 * (NEM-464): from a Cloud backup of a Home this Account owns.
 */
export type HomeRestore = {
    /** The Cloud backups of every Home this Account owns, newest first. */
    listBackups: () => Promise<RestorableCloudBackup[]>
    /**
     * Restores `backup` onto the Controller being claimed. Ask the Owner to
     * confirm the old Controller is retired first. Uses this phone's
     * Backup key, or `recoveryKey` when given.
     */
    restore: (
        backup: RestorableCloudBackup,
        options: { recoveryKey?: string; onStarted?: () => void }
    ) => Promise<OwnedHomeRestoreResult>
    /**
     * Opens the restored Home. When this phone has no keys there, or the
     * restored Home doesn't know it, it is sent to pair again.
     */
    openRestoredHome: (backup: RestorableCloudBackup) => void
}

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
     * Every Controller that answers on this network, at `typed` and at the
     * addresses mDNS finds, once each, by `controllerId`, in the order they
     * were found.
     */
    findControllers: (
        signal?: AbortSignal,
        typed?: string | null
    ) => Promise<FoundControllers>
    /** The active Home's typed IP address, if any. */
    typedAddress: string | null
    /** Keeps an IP address for the active Home on this phone, or forgets it. */
    setTypedAddress: (address: string | null) => void
    /**
     * Why each address the active Home's last pairing tried did not link,
     * in order. Empty when it found no address at all.
     */
    linkAttempts: LinkAttempt[]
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
    /** Restore a Home onto the Controller being claimed; null without Convex. */
    homeRestore: HomeRestore | null
}

const HomeSessionContext = createContext<HomeSessionValue | null>(null)

/**
 * Asks every address who it is and keeps one entry per `controllerId`, so
 * the person picks a Controller by its identity, never by whichever
 * address answered first (ADR-0008). A Controller still connecting has no
 * ID yet, so it is listed once per address.
 */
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

/** Browses mDNS, finding nothing when browsing fails. */
async function browse(
    browseLan: LanBrowser | undefined,
    signal?: AbortSignal
): Promise<LocalAddress[]> {
    if (!browseLan) return []
    return browseLan({ signal }).catch(() => [])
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
    // A typed address change bumps this, so the active Home reads it again.
    const [typedRevision, setTypedRevision] = useState(0)
    const foundAddress = useMemo(() => {
        void typedRevision
        return selectedId === null
            ? undefined
            : (typedAddressStore.get(selectedId) ?? undefined)
    }, [selectedId, typedAddressStore, typedRevision])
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
            setJoin((join) =>
                join?.home.controllerId === controllerId ? join : null
            )
        },
        [activeHomeStore]
    )

    const joinHome = useCallback(
        (home: MobileHome, kind: JoinKind) => {
            // An address typed to find a new Controller stays with it.
            if (home.address) {
                typedAddressStore.set(home.controllerId, home.address)
                setTypedRevision((n) => n + 1)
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
            setTypedRevision((n) => n + 1)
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
                ...(await browse(browseLan, signal)).filter(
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

    /**
     * Opens a Local link to `home`: at its typed address and the address it
     * last linked at first, then at every address mDNS finds.
     */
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
            const found = (await browse(browseLan, signal)).filter(
                (address) => !tried.has(address.host)
            )
            return reach(found)
        },
        [browseLan, identify, openLink, lastHostStore]
    )

    const createPairing = useCallback(
        (home: MobileHome) => {
            const tried: LinkAttempt[] = []
            const publish = () =>
                setAttempts({
                    controllerId: home.controllerId,
                    attempts: [...tried],
                })
            return createAccessClientPairing({
                home,
                keyStore: accessClientKeyStore,
                // mDNS browsing, then `identify` at each address it found.
                linkTimeoutMs: 15_000,
                openLocalLink: (signal) => {
                    tried.length = 0
                    publish()
                    return reachHome(home, signal, (attempt) => {
                        tried.push(attempt)
                        publish()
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

    // Homes restored in this session, so losing this phone's pairing there
    // says why.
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
                    // The restored Home answers as the backup's Controller,
                    // where the new one did.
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
                // The restored Home answers where the new Controller did.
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
    const homeName = activeHome?.name
    const homeAddress = activeHome?.address
    const controllerConnectors = useMemo<Partial<ControllerConnectors>>(
        () => ({
            // At home the app reaches the Controller only over its Local
            // link (ADR-0044).
            openLocalLink: ({ controllerId, signal }) =>
                reachHome(
                    {
                        controllerId,
                        name: homeName ?? '',
                        address: homeAddress,
                    },
                    signal
                ),
            // While Core restarts, the Updater answers its status in plain
            // HTTP: at the host the Local link last opened at, even before
            // a restart of this app, or at an address mDNS advertises for
            // this Home.
            readUpdaterStatus: ({ controllerId }) =>
                readUpdaterStatusNear({
                    controllerId,
                    hosts: [lastHostStore.get(controllerId), homeAddress],
                    browseLan: () => browse(browseLan),
                    read: readUpdaterStatusAt,
                }),
            ...connectors,
            onHomeNetwork: homeNetwork.check,
        }),
        [
            connectors,
            homeNetwork,
            reachHome,
            homeName,
            homeAddress,
            lastHostStore,
            browseLan,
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
                // A new Home gets a new connection; nothing carries over.
                backupKeyStore={backupKeyStore}
                connectors={controllerConnectors}
                controllerId={activeHome?.controllerId ?? null}
                convex={convex}
                key={activeHome?.controllerId ?? 'no-home'}
                // mDNS browsing, then `identify` at each address it found.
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
    /** The Home was restored from a backup in this session. */
    restored: boolean
}) {
    const { pairingLoss } = useController()
    const { home, onLost, restored } = props
    useEffect(() => {
        if (pairingLoss?.controllerId !== home.controllerId) return
        // A restored Home has no Access Client paired after its backup.
        onLost(
            restored && pairingLoss.reason === 'unknown_access_client'
                ? `${home.name} was restored from a backup taken before this phone was paired. Pair it again at home.`
                : pairAgainNotice(pairingLoss.reason, home.name)
        )
    }, [home, onLost, pairingLoss, restored])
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
