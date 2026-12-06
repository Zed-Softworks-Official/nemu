'use client'

import {
    type AccessClient,
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    type ApplyUpdateResponse,
    type AssignRoomRequest,
    type CapabilityView,
    type CommandResult,
    type CommissioningProgress,
    type CommissionRequest,
    type CommissionResponse,
    type ConnectionStatus,
    type ControllerFeature,
    type CreateRoomRequest,
    type Device,
    type DeviceCommand,
    type DeviceEvent,
    type DeviceProtocol,
    deviceEventRefreshesInventory,
    type HealthTrend,
    type HistoryQuery,
    type HistoryQueryRead,
    type HomeMeterDesignation,
    type HomeMeterDesignationSelection,
    type HouseholdMember,
    type MatterWifiResponse,
    type PatchDeviceRequest,
    type PatchOutletRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    type ReleaseChannel,
    type RenameDeviceRequest,
    type RenameRoomRequest,
    type Room,
    type SaveMatterWifiRequest,
    type ServiceLogRequest,
    type ServiceLogSnapshot,
    type SessionResponse,
    type SwitchReleaseChannelResponse,
    type SystemStatus,
    statusFromMode,
} from '@nemu/protocol'
import type { ConvexReactClient } from 'convex/react'
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react'
import {
    applyAccessClientApproval,
    approvalDecisionError,
    pendingAccessClientApprovals,
} from './access-client-approvals.ts'
import type { AccessClientKeyStore } from './access-client-keys.ts'
import type { BackupKeyStore } from './backup-key.ts'
import type {
    ChannelHandoffGrant,
    ChannelHandoffOffer,
} from './channel-handoff.ts'
import {
    commissioningFailedStepLabel,
    commissioningFailureGuidance,
} from './commissioning-progress.ts'
import {
    ControllerConnection,
    type ControllerConnectors,
    type ControllerUnreachable,
    type PairingLoss,
} from './connection.ts'
import { SharedSession } from './shared-session.ts'
import type { LocalLinkSetupApi } from './transports/local-link-open.ts'
import type { RelayApi } from './transports/relay.ts'
import type { FollowedUpdate, UpdateMemoryStore } from './update-follower.ts'

type ControllerContextValue = {
    connection: ControllerConnection
    status: ConnectionStatus
    /**
     * Set when this client must pair again at home: its keys are lost, or
     * the Controller revoked or no longer knows it. Needs a key store.
     */
    pairingLoss: PairingLoss | null
    /**
     * Set while neither the Home network nor the Relay reaches the
     * Controller, with what this device itself could reach.
     */
    unreachable: ControllerUnreachable | null
    reprobe: () => Promise<void>
    getDevices: () => Promise<Device[]>
    queryHistory: (query: HistoryQuery) => Promise<HistoryQueryRead>
    getHomeMeterDesignation: () => Promise<HomeMeterDesignation | null>
    designateHomeMeter: (
        selection: HomeMeterDesignationSelection
    ) => Promise<HomeMeterDesignation>
    sendCommand: (cmd: DeviceCommand) => Promise<CommandResult>
    permitJoin: (seconds: number) => Promise<PermitJoinResponse>
    commissionMatter: (
        request: CommissionRequest
    ) => Promise<CommissionResponse>
    cancelMatterCommission: () => Promise<CommissionResponse>
    getMatterWifi: () => Promise<MatterWifiResponse>
    saveMatterWifi: (
        request: SaveMatterWifiRequest
    ) => Promise<MatterWifiResponse>
    getRooms: () => Promise<Room[]>
    createRoom: (request: CreateRoomRequest) => Promise<Room>
    patchRoom: (roomId: string, patch: PatchRoomRequest) => Promise<Room>
    /** `destinationRoomId: null` moves the Room's contents to No Room. */
    deleteRoom: (
        roomId: string,
        destinationRoomId: string | null
    ) => Promise<void>
    patchDevice: (
        deviceId: string,
        patch: PatchDeviceRequest
    ) => Promise<Device>
    patchOutlet: (
        deviceId: string,
        outletId: string,
        patch: PatchOutletRequest
    ) => Promise<void>
    forgetDevice: (deviceId: string) => Promise<void>
    /**
     * Device and Room setup over a Local link or Relay. Each rejects with an
     * `ApiError` whose `code` comes from the Controller, for example
     * `inactive_membership`, `destination_not_found`, or
     * `unsupported_action`.
     * Nothing is queued while the Controller is unreachable.
     */
    renameDevice: (request: RenameDeviceRequest) => Promise<Device>
    assignRoom: (request: AssignRoomRequest) => Promise<Device>
    removeDevice: (deviceId: string) => Promise<void>
    renameRoom: (request: RenameRoomRequest) => Promise<Room>
    getMembers: () => Promise<HouseholdMember[]>
    inviteMember: (email: string) => Promise<HouseholdMember>
    removeMember: (memberId: string) => Promise<void>
    /** The Home's Access Clients, each named by its Access Client ID. */
    listAccessClients: () => Promise<AccessClient[]>
    revokeAccessClient: (accessClientId: string) => Promise<void>
    /** Revokes this Access Client only. */
    revokeCurrentAccessClient: () => Promise<void>
    leaveHome: () => Promise<void>
    getReleaseStatus: ControllerConnection['getReleaseStatus']
    /** The caller's Membership role, only for deciding what to show. */
    getSession: () => Promise<SessionResponse>
    getSystemStatus: () => Promise<SystemStatus>
    getHealthTrend: (since?: string) => Promise<HealthTrend>
    /** Owners only. Rejects with an `ApiError` coded by `serviceLogErrorCode`. */
    getServiceLog: (request: ServiceLogRequest) => Promise<ServiceLogSnapshot>
    installRelease: (platformVersion?: string) => Promise<ApplyUpdateResponse>
    rollbackRelease: () => Promise<ApplyUpdateResponse>
    /** Whatever Update the Controller reports, whoever started it. */
    followedUpdate: FollowedUpdate
    switchReleaseChannel: (
        channel: ReleaseChannel
    ) => Promise<SwitchReleaseChannelResponse>
    /** Pairs the other channel's dashboard for this Membership (ADR-0046). */
    approveChannelHandoff: (
        offer: ChannelHandoffOffer
    ) => Promise<ChannelHandoffGrant>
    /**
     * Automations, the Home timezone and the Home location (NEM-410), on a
     * Local link or over Relay. Gate the UI on
     * `useControllerFeature('automations')`; an older Controller answers
     * `unsupported_action`.
     */
    listAutomations: ControllerConnection['listAutomations']
    listDeviceStateFields: ControllerConnection['listDeviceStateFields']
    getAutomation: ControllerConnection['getAutomation']
    createAutomation: ControllerConnection['createAutomation']
    updateAutomation: ControllerConnection['updateAutomation']
    deleteAutomation: ControllerConnection['deleteAutomation']
    setAutomationEnabled: ControllerConnection['setAutomationEnabled']
    runAutomationNow: ControllerConnection['runAutomationNow']
    listAutomationRuns: ControllerConnection['listAutomationRuns']
    getAutomationAttention: ControllerConnection['getAutomationAttention']
    getHomeTimezone: ControllerConnection['getHomeTimezone']
    setHomeTimezone: ControllerConnection['setHomeTimezone']
    getHomeLocation: ControllerConnection['getHomeLocation']
    setHomeLocation: ControllerConnection['setHomeLocation']
    clearHomeLocation: ControllerConnection['clearHomeLocation']
}

const ControllerContext = createContext<ControllerContextValue | null>(null)
const SharedSessionContext = createContext<SharedSession | null>(null)

export type ControllerProviderProps = {
    children: ReactNode
    convex?: ConvexReactClient
    relayApi?: RelayApi
    /**
     * This client's Access Client keys. Every request is sealed with them,
     * on a Local link or the Relay; they are the only credential.
     */
    accessClientKeyStore: AccessClientKeyStore
    /** Where this client keeps the Home's Backup key, if it keeps one. */
    backupKeyStore?: BackupKeyStore
    /** How long a Local link may take to open and first answer. */
    localLinkTimeoutMs?: number
    /**
     * The Convex setup mailbox. With `convex`, the browser reaches the
     * Controller over a WebRTC Local link first (ADR-0044).
     */
    localLinkSetupApi?: LocalLinkSetupApi
    /** The selected Home. Scopes its Local link, Relay, and keys. */
    controllerId?: string | null
    /** Replace network access, e.g. with `fakeControllerConnectors`. */
    connectors?: Partial<ControllerConnectors>
    /** Use a prebuilt connection instead of building one from props. */
    connection?: ControllerConnection
    /** Auto-start connection manager (default true). */
    autoStart?: boolean
    /** False until Convex has a user token. Local links still open. */
    relayAllowed?: boolean
    /** Keeps the last-seen Update across app restarts. */
    updateMemoryStore?: UpdateMemoryStore
}

export function ControllerProvider({
    children,
    convex,
    relayApi,
    accessClientKeyStore,
    backupKeyStore,
    localLinkTimeoutMs,
    localLinkSetupApi,
    controllerId,
    connectors,
    connection: providedConnection,
    autoStart = true,
    relayAllowed = true,
    updateMemoryStore,
}: ControllerProviderProps) {
    const relayAllowedRef = useRef(relayAllowed)
    const relayWasAllowed = useRef(relayAllowed)
    relayAllowedRef.current = relayAllowed
    const connection = useMemo(
        () =>
            providedConnection ??
            new ControllerConnection({
                convex,
                relayApi,
                accessClientKeyStore,
                backupKeyStore,
                localLinkTimeoutMs,
                localLinkSetupApi,
                controllerId,
                connectors,
                updateMemoryStore,
                relayAllowed: () => relayAllowedRef.current,
            }),
        [
            providedConnection,
            convex,
            relayApi,
            accessClientKeyStore,
            backupKeyStore,
            localLinkTimeoutMs,
            localLinkSetupApi,
            controllerId,
            connectors,
            updateMemoryStore,
        ]
    )

    const [status, setStatus] = useState<ConnectionStatus>(
        statusFromMode('probing')
    )

    const sharedSession = useMemo(
        () => new SharedSession(() => connection.getSession()),
        [connection]
    )
    useEffect(() => {
        sharedSession.connect(status.mode)
    }, [sharedSession, status.mode])

    const [followedUpdate, setFollowedUpdate] = useState<FollowedUpdate>(() =>
        connection.getFollowedUpdate()
    )
    useEffect(
        () => connection.subscribeFollowedUpdate(setFollowedUpdate),
        [connection]
    )

    const [pairingLoss, setPairingLoss] = useState<PairingLoss | null>(null)
    useEffect(
        () => connection.subscribePairingLoss(setPairingLoss),
        [connection]
    )

    const [unreachable, setUnreachable] =
        useState<ControllerUnreachable | null>(() =>
            connection.getUnreachable()
        )
    useEffect(() => {
        setUnreachable(connection.getUnreachable())
        return connection.subscribeUnreachable(setUnreachable)
    }, [connection])

    useEffect(() => {
        const unsub = connection.subscribeStatus(setStatus)
        if (autoStart) {
            void connection.start()
        }
        return () => {
            unsub()
            connection.stop()
        }
    }, [connection, autoStart])

    useEffect(() => {
        const becameAllowed = relayAllowed && !relayWasAllowed.current
        relayWasAllowed.current = relayAllowed
        if (!autoStart || !becameAllowed) return
        void connection.authReady()
    }, [connection, autoStart, relayAllowed])

    const reprobe = useCallback(() => connection.reprobe(), [connection])
    const getDevices = useCallback(() => connection.getDevices(), [connection])
    const queryHistory = useCallback(
        (query: HistoryQuery) => connection.queryHistory(query),
        [connection]
    )
    const getHomeMeterDesignation = useCallback(
        () => connection.getHomeMeterDesignation(),
        [connection]
    )
    const designateHomeMeter = useCallback(
        (selection: HomeMeterDesignationSelection) =>
            connection.designateHomeMeter(selection),
        [connection]
    )
    const sendCommand = useCallback(
        (cmd: DeviceCommand) => connection.sendCommand(cmd),
        [connection]
    )
    const permitJoin = useCallback(
        (seconds: number) => connection.permitJoin(seconds),
        [connection]
    )
    const commissionMatter = useCallback(
        (request: CommissionRequest) => connection.commissionMatter(request),
        [connection]
    )
    const cancelMatterCommission = useCallback(
        () => connection.cancelMatterCommission(),
        [connection]
    )
    const getMatterWifi = useCallback(
        () => connection.getMatterWifi(),
        [connection]
    )
    const saveMatterWifi = useCallback(
        (request: SaveMatterWifiRequest) => connection.saveMatterWifi(request),
        [connection]
    )
    const getRooms = useCallback(() => connection.getRooms(), [connection])
    const createRoom = useCallback(
        (request: CreateRoomRequest) => connection.createRoom(request),
        [connection]
    )
    const patchRoom = useCallback(
        (roomId: string, patch: PatchRoomRequest) =>
            connection.patchRoom(roomId, patch),
        [connection]
    )
    const deleteRoom = useCallback(
        (roomId: string, destinationRoomId: string | null) =>
            connection.deleteRoom(roomId, destinationRoomId),
        [connection]
    )
    const patchDevice = useCallback(
        (deviceId: string, patch: PatchDeviceRequest) =>
            connection.patchDevice(deviceId, patch),
        [connection]
    )
    const patchOutlet = useCallback(
        (deviceId: string, outletId: string, patch: PatchOutletRequest) =>
            connection.patchOutlet(deviceId, outletId, patch),
        [connection]
    )
    const forgetDevice = useCallback(
        (deviceId: string) => connection.forgetDevice(deviceId),
        [connection]
    )
    const renameDevice = useCallback(
        (request: RenameDeviceRequest) => connection.renameDevice(request),
        [connection]
    )
    const assignRoom = useCallback(
        (request: AssignRoomRequest) => connection.assignRoom(request),
        [connection]
    )
    const removeDevice = useCallback(
        (deviceId: string) => connection.removeDevice(deviceId),
        [connection]
    )
    const renameRoom = useCallback(
        (request: RenameRoomRequest) => connection.renameRoom(request),
        [connection]
    )
    const getMembers = useCallback(() => connection.getMembers(), [connection])
    const inviteMember = useCallback(
        (email: string) => connection.inviteMember(email),
        [connection]
    )
    const removeMember = useCallback(
        (memberId: string) => connection.removeMember(memberId),
        [connection]
    )
    const listAccessClients = useCallback(
        () => connection.listAccessClients(),
        [connection]
    )
    const revokeAccessClient = useCallback(
        (accessClientId: string) =>
            connection.revokeAccessClient(accessClientId),
        [connection]
    )
    const revokeCurrentAccessClient = useCallback(
        () => connection.revokeCurrentAccessClient(),
        [connection]
    )
    const leaveHome = useCallback(() => connection.leaveHome(), [connection])
    const getSession = useCallback(() => connection.getSession(), [connection])
    const getReleaseStatus = useCallback(
        (options?: Parameters<ControllerConnection['getReleaseStatus']>[0]) =>
            connection.getReleaseStatus(options),
        [connection]
    )
    const getSystemStatus = useCallback(
        () => connection.getSystemStatus(),
        [connection]
    )
    const getHealthTrend = useCallback(
        (since?: string) => connection.getHealthTrend(since),
        [connection]
    )
    const getServiceLog = useCallback(
        (request: ServiceLogRequest) => connection.getServiceLog(request),
        [connection]
    )
    const installRelease = useCallback(
        (platformVersion?: string) =>
            connection.installRelease(platformVersion),
        [connection]
    )
    const rollbackRelease = useCallback(
        () => connection.rollbackRelease(),
        [connection]
    )
    const switchReleaseChannel = useCallback(
        (channel: ReleaseChannel) => connection.switchReleaseChannel(channel),
        [connection]
    )
    const approveChannelHandoff = useCallback(
        (offer: ChannelHandoffOffer) => connection.approveChannelHandoff(offer),
        [connection]
    )

    const listAutomations = useCallback<
        ControllerConnection['listAutomations']
    >((...args) => connection.listAutomations(...args), [connection])
    const listDeviceStateFields = useCallback<
        ControllerConnection['listDeviceStateFields']
    >((...args) => connection.listDeviceStateFields(...args), [connection])
    const getAutomation = useCallback<ControllerConnection['getAutomation']>(
        (...args) => connection.getAutomation(...args),
        [connection]
    )
    const createAutomation = useCallback<
        ControllerConnection['createAutomation']
    >((...args) => connection.createAutomation(...args), [connection])
    const updateAutomation = useCallback<
        ControllerConnection['updateAutomation']
    >((...args) => connection.updateAutomation(...args), [connection])
    const deleteAutomation = useCallback<
        ControllerConnection['deleteAutomation']
    >((...args) => connection.deleteAutomation(...args), [connection])
    const setAutomationEnabled = useCallback<
        ControllerConnection['setAutomationEnabled']
    >((...args) => connection.setAutomationEnabled(...args), [connection])
    const runAutomationNow = useCallback<
        ControllerConnection['runAutomationNow']
    >((...args) => connection.runAutomationNow(...args), [connection])
    const listAutomationRuns = useCallback<
        ControllerConnection['listAutomationRuns']
    >((...args) => connection.listAutomationRuns(...args), [connection])
    const getAutomationAttention = useCallback<
        ControllerConnection['getAutomationAttention']
    >((...args) => connection.getAutomationAttention(...args), [connection])
    const getHomeTimezone = useCallback<
        ControllerConnection['getHomeTimezone']
    >((...args) => connection.getHomeTimezone(...args), [connection])
    const setHomeTimezone = useCallback<
        ControllerConnection['setHomeTimezone']
    >((...args) => connection.setHomeTimezone(...args), [connection])
    const getHomeLocation = useCallback<
        ControllerConnection['getHomeLocation']
    >((...args) => connection.getHomeLocation(...args), [connection])
    const setHomeLocation = useCallback<
        ControllerConnection['setHomeLocation']
    >((...args) => connection.setHomeLocation(...args), [connection])
    const clearHomeLocation = useCallback<
        ControllerConnection['clearHomeLocation']
    >((...args) => connection.clearHomeLocation(...args), [connection])

    const value = useMemo(
        () => ({
            connection,
            status,
            pairingLoss,
            unreachable,
            reprobe,
            getDevices,
            queryHistory,
            getHomeMeterDesignation,
            designateHomeMeter,
            sendCommand,
            permitJoin,
            commissionMatter,
            cancelMatterCommission,
            getMatterWifi,
            saveMatterWifi,
            getRooms,
            createRoom,
            patchRoom,
            deleteRoom,
            patchDevice,
            patchOutlet,
            forgetDevice,
            renameDevice,
            assignRoom,
            removeDevice,
            renameRoom,
            getMembers,
            inviteMember,
            removeMember,
            listAccessClients,
            revokeAccessClient,
            revokeCurrentAccessClient,
            leaveHome,
            getSession,
            getReleaseStatus,
            getSystemStatus,
            getHealthTrend,
            getServiceLog,
            installRelease,
            rollbackRelease,
            followedUpdate,
            switchReleaseChannel,
            approveChannelHandoff,
            listAutomations,
            listDeviceStateFields,
            getAutomation,
            createAutomation,
            updateAutomation,
            deleteAutomation,
            setAutomationEnabled,
            runAutomationNow,
            listAutomationRuns,
            getAutomationAttention,
            getHomeTimezone,
            setHomeTimezone,
            getHomeLocation,
            setHomeLocation,
            clearHomeLocation,
        }),
        [
            connection,
            status,
            pairingLoss,
            unreachable,
            reprobe,
            getDevices,
            queryHistory,
            getHomeMeterDesignation,
            designateHomeMeter,
            sendCommand,
            permitJoin,
            commissionMatter,
            cancelMatterCommission,
            getMatterWifi,
            saveMatterWifi,
            getRooms,
            createRoom,
            patchRoom,
            deleteRoom,
            patchDevice,
            patchOutlet,
            forgetDevice,
            renameDevice,
            assignRoom,
            removeDevice,
            renameRoom,
            getMembers,
            inviteMember,
            removeMember,
            listAccessClients,
            revokeAccessClient,
            revokeCurrentAccessClient,
            leaveHome,
            getSession,
            getReleaseStatus,
            getSystemStatus,
            getHealthTrend,
            getServiceLog,
            installRelease,
            rollbackRelease,
            followedUpdate,
            switchReleaseChannel,
            approveChannelHandoff,
            listAutomations,
            listDeviceStateFields,
            getAutomation,
            createAutomation,
            updateAutomation,
            deleteAutomation,
            setAutomationEnabled,
            runAutomationNow,
            listAutomationRuns,
            getAutomationAttention,
            getHomeTimezone,
            setHomeTimezone,
            getHomeLocation,
            setHomeLocation,
            clearHomeLocation,
        ]
    )

    return (
        <ControllerContext.Provider value={value}>
            <SharedSessionContext.Provider value={sharedSession}>
                {children}
            </SharedSessionContext.Provider>
        </ControllerContext.Provider>
    )
}

export function useController(): ControllerContextValue {
    const ctx = useContext(ControllerContext)
    if (!ctx) {
        throw new Error(
            'useController must be used within a ControllerProvider'
        )
    }
    return ctx
}

/**
 * This session (role and features) as the connected Controller reports it,
 * or `null` while unknown: offline, still reading, or refused. Every caller
 * shares one read per connection (NEM-430), made again whenever the transport
 * changes, so a Controller updated or a role changed while away is picked up.
 */
export function useControllerSession(): SessionResponse | null {
    const shared = useContext(SharedSessionContext)
    if (!shared) {
        throw new Error(
            'useControllerSession must be used within a ControllerProvider'
        )
    }
    return useSyncExternalStore(
        useCallback((listener) => shared.subscribe(listener), [shared]),
        () => shared.current(),
        () => null
    )
}

/**
 * Whether the connected Controller announces `feature` in its session:
 * `null` while unknown (offline, still reading, or refused), so a surface
 * the Controller may not serve stays hidden.
 */
export function useControllerFeature(
    feature: ControllerFeature
): boolean | null {
    const session = useControllerSession()
    return session === null ? null : session.features.includes(feature)
}

/** Relay pushes no Device state, so Devices are read again this often. */
const RELAY_DEVICES_REFRESH_MS = 5_000

export function useDevices(): {
    devices: Device[] | undefined
    error: Error | null
    refresh: () => Promise<void>
    status: ConnectionStatus
} {
    const { connection, status, getDevices } = useController()
    const [devices, setDevices] = useState<Device[] | undefined>(undefined)
    const [error, setError] = useState<Error | null>(null)

    const refresh = useCallback(async () => {
        try {
            const next = await getDevices()
            setDevices(next)
            setError(null)
        } catch (err) {
            setError(err instanceof Error ? err : new Error(String(err)))
        }
    }, [getDevices])

    useEffect(() => {
        if (status.mode === 'lan') {
            void refresh()
            return
        }
        if (status.mode !== 'relay') return
        let stopped = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const poll = async () => {
            await refresh()
            // Wait for the answer first, so slow reads never pile up.
            if (!stopped) {
                timer = setTimeout(() => void poll(), RELAY_DEVICES_REFRESH_MS)
            }
        }
        void poll()
        return () => {
            stopped = true
            clearTimeout(timer)
        }
    }, [status.mode, refresh])

    useEffect(() => {
        return connection.subscribeEvents((event: DeviceEvent) => {
            if (deviceEventRefreshesInventory(event)) {
                void refresh()
            }
        })
    }, [connection, refresh])

    return { devices, error, refresh, status }
}

/**
 * Relay pushes no approval events, and a request expires on its own, so the
 * list is read again this often.
 */
const APPROVALS_REFRESH_MS = 15_000

/**
 * Pending Access Client approval requests this Access Client may decide
 * (ADR-0039), oldest first: its own Membership's, or every Membership's for
 * an Owner. Over a Local link they follow the live events; over Relay they are read
 * again every 15 s. `decide` approves or denies one over either path and
 * keeps the Controller's refusal code.
 */
export function useAccessClientApprovals(): {
    approvals: AccessClientApproval[]
    error: Error | null
    refresh: () => Promise<void>
    decide: (
        approvalId: string,
        decision: AccessClientApprovalDecision
    ) => Promise<AccessClientApproval>
} {
    const { connection, status } = useController()
    const [approvals, setApprovals] = useState<AccessClientApproval[]>([])
    const [error, setError] = useState<Error | null>(null)
    const connected = status.mode === 'lan' || status.mode === 'relay'

    const refresh = useCallback(async () => {
        try {
            const listed = await connection.listAccessClientApprovals()
            setApprovals(
                pendingAccessClientApprovals(
                    listed.reduce(applyAccessClientApproval, []),
                    Date.now()
                )
            )
            setError(null)
        } catch (err) {
            setError(err instanceof Error ? err : new Error(String(err)))
        }
    }, [connection])

    useEffect(() => {
        if (!connected) {
            setApprovals([])
            return
        }
        let stopped = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const poll = async () => {
            await refresh()
            if (!stopped) {
                timer = setTimeout(() => void poll(), APPROVALS_REFRESH_MS)
            }
        }
        void poll()
        return () => {
            stopped = true
            clearTimeout(timer)
        }
    }, [connected, refresh])

    useEffect(
        () =>
            connection.subscribeAccessClientApprovals((approval) =>
                setApprovals((shown) =>
                    pendingAccessClientApprovals(
                        applyAccessClientApproval(shown, approval),
                        Date.now()
                    )
                )
            ),
        [connection]
    )

    const decide = useCallback(
        async (approvalId: string, decision: AccessClientApprovalDecision) => {
            const decided = await connection.decideAccessClientApproval(
                approvalId,
                decision
            )
            setApprovals((shown) => applyAccessClientApproval(shown, decided))
            return decided
        },
        [connection]
    )

    return { approvals, error, refresh, decide }
}

/**
 * `useAccessClientApprovals` for an approver's screen: one decision at a
 * time, with the request being decided (`busyApprovalId`) and why the last
 * decision failed (`decideError`), in words to show the approver.
 */
export function useAccessClientApprovalDecisions(): {
    approvals: AccessClientApproval[]
    error: Error | null
    busyApprovalId: string | null
    decideError: string | null
    decide: (
        approval: AccessClientApproval,
        decision: AccessClientApprovalDecision
    ) => Promise<void>
} {
    const { approvals, error, decide: decideOne } = useAccessClientApprovals()
    const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
    const [decideError, setDecideError] = useState<string | null>(null)

    const decide = useCallback(
        async (
            approval: AccessClientApproval,
            decision: AccessClientApprovalDecision
        ) => {
            setBusyApprovalId(approval.approvalId)
            setDecideError(null)
            try {
                await decideOne(approval.approvalId, decision)
            } catch (err) {
                setDecideError(approvalDecisionError(err))
            } finally {
                setBusyApprovalId(null)
            }
        },
        [decideOne]
    )

    return { approvals, error, busyApprovalId, decideError, decide }
}

export function useCapabilityState(): {
    view: CapabilityView | null
    status: ConnectionStatus
} {
    const { connection, status } = useController()
    const [view, setView] = useState<CapabilityView | null>(
        connection.getCapabilityView()
    )

    useEffect(() => connection.subscribeCapabilityView(setView), [connection])

    return { view, status }
}

export type DevicePairingPhase =
    | 'idle'
    | 'discovering'
    | 'configuring'
    | 'saving'
    | 'success'
    | 'error'

export type PairingKind = 'unset' | 'zigbee' | 'matter'

export type MatterPairingStep = 'ready' | 'scan' | 'wifi' | 'connecting'

export type PairingInterview = {
    externalId: string
    status: 'started' | 'successful' | 'failed'
    error?: string
    message?: string
}

export type CommissionProgress = {
    stage: string
    message?: string
}

const RELAY_JOIN_POLL_MS = 2_000
const MATTER_CONNECT_MS = 240_000
const MATTER_CONNECTED_WAIT_MS = 20_000

export function useDevicePairing(): {
    phase: DevicePairingPhase
    status: ConnectionStatus
    protocol: DeviceProtocol
    pairingKind: PairingKind
    matterStep: MatterPairingStep | null
    interviews: PairingInterview[]
    discoveredDevices: Device[]
    selectedDevice: Device | null
    rooms: Room[]
    roomsLoading: boolean
    roomsError: Error | null
    error: Error | null
    secondsRemaining: number
    commissionProgress: CommissionProgress | null
    /**
     * The Protocol-neutral step commissioning has reached, or the step that
     * failed. Arrives the same over a Local link and over Relay.
     */
    commissioningStep: CommissioningProgress | null
    /** Connected over Relay, which never carries a Matter pairing code. */
    matterNeedsHomeNetwork: boolean
    /** `null` until it is read, which needs the Home network. */
    savedWifi: MatterWifiResponse | null
    chooseMatter: () => void
    chooseZigbee: () => void
    setMatterStep: (step: MatterPairingStep) => void
    startDiscovery: () => Promise<void>
    startMatterCommission: (request: CommissionRequest) => Promise<void>
    selectDevice: (device: Device) => Promise<void>
    configureDevice: (input: PatchDeviceRequest) => Promise<Device>
    reset: () => void
} {
    const {
        connection,
        status,
        permitJoin,
        commissionMatter,
        cancelMatterCommission,
        getMatterWifi,
        getDevices,
        getRooms,
        patchDevice,
    } = useController()
    const [protocol, setProtocol] = useState<DeviceProtocol>('zigbee')
    const [pairingKind, setPairingKind] = useState<PairingKind>('unset')
    const [matterStep, setMatterStep] = useState<MatterPairingStep | null>(null)
    const [phase, setPhase] = useState<DevicePairingPhase>('idle')
    const [interviews, setInterviews] = useState<PairingInterview[]>([])
    const [discoveredDevices, setDiscoveredDevices] = useState<Device[]>([])
    const [selectedDevice, setSelectedDevice] = useState<Device | null>(null)
    const [rooms, setRooms] = useState<Room[]>([])
    const [roomsLoading, setRoomsLoading] = useState(false)
    const [roomsError, setRoomsError] = useState<Error | null>(null)
    const [error, setError] = useState<Error | null>(null)
    const [expiresAt, setExpiresAt] = useState<number | null>(null)
    const [secondsRemaining, setSecondsRemaining] = useState(0)
    const [commissionProgress, setCommissionProgress] =
        useState<CommissionProgress | null>(null)
    const [commissioningStep, setCommissioningStep] =
        useState<CommissioningProgress | null>(null)
    const [savedWifi, setSavedWifi] = useState<MatterWifiResponse | null>(null)
    const lastMatterRequest = useRef<CommissionRequest | null>(null)
    const knownDeviceIds = useRef(new Set<string>())
    const phaseRef = useRef(phase)
    phaseRef.current = phase
    const discoveredDevicesRef = useRef(discoveredDevices)
    discoveredDevicesRef.current = discoveredDevices
    const commissionProgressRef = useRef(commissionProgress)
    commissionProgressRef.current = commissionProgress
    const commissioningStepRef = useRef(commissioningStep)
    commissioningStepRef.current = commissioningStep
    /** Whether the Controller has said the Device is commissioned. */
    const commissionConnected = () =>
        commissionProgressRef.current?.stage === 'connected' ||
        commissioningStepRef.current?.status === 'completed'
    const pairingAttemptRef = useRef(0)

    const beginPairingAttempt = () => {
        pairingAttemptRef.current += 1
        return pairingAttemptRef.current
    }

    const isCurrentPairingAttempt = (attempt: number) =>
        pairingAttemptRef.current === attempt

    const stopPairingRadios = useCallback(async () => {
        try {
            await cancelMatterCommission()
        } catch {
            // Leaving the wizard must not fail if the bridge is already down.
        }
        try {
            await permitJoin(0)
        } catch {
            // Zigbee close is best-effort (relay / no radio).
        }
    }, [cancelMatterCommission, permitJoin])

    const stopPairingRadiosRef = useRef(stopPairingRadios)
    stopPairingRadiosRef.current = stopPairingRadios

    useEffect(() => {
        return () => {
            void stopPairingRadiosRef.current()
        }
    }, [])

    const absorbMatterJoins = useCallback(async (): Promise<Device[]> => {
        try {
            const devices = await getDevices()
            const known = knownDeviceIds.current
            const connected = commissionConnected()
            const candidates = devices.filter((device) =>
                isMatterJoinCandidate(device, known, connected)
            )
            const unknown = candidates.filter((device) => !known.has(device.id))
            const alreadyDiscovered = discoveredDevicesRef.current
            const joined =
                unknown.length > 0
                    ? unknown
                    : alreadyDiscovered.length > 0
                      ? alreadyDiscovered
                      : connected
                        ? candidates.filter(
                              (device) =>
                                  device.protocol === 'matter' ||
                                  device.protocol === undefined
                          )
                        : candidates.filter(
                              (device) => device.protocol === 'matter'
                          )
            if (joined.length === 0) return []
            setDiscoveredDevices((current) => {
                const seen = new Set(current.map((device) => device.id))
                const next = [...current]
                for (const device of joined) {
                    if (!seen.has(device.id)) next.push(device)
                }
                discoveredDevicesRef.current = next
                return next
            })
            return joined
        } catch {
            return []
        }
    }, [getDevices])

    useEffect(() => {
        if (phase !== 'discovering') return

        const attempt = pairingAttemptRef.current
        return connection.subscribeEvents((event: DeviceEvent) => {
            if (!isCurrentPairingAttempt(attempt)) return
            if (event.type === 'commissionProgress') {
                const progress = {
                    stage: event.stage,
                    message: event.message,
                }
                commissionProgressRef.current = progress
                setCommissionProgress(progress)
                if (protocol === 'matter' && event.stage === 'connected') {
                    setExpiresAt(Date.now() + MATTER_CONNECTED_WAIT_MS)
                    void absorbMatterJoins()
                }
            }

            if (event.type === 'commissioningStep') {
                const { type: _type, ...progress } = event
                commissioningStepRef.current = progress
                setCommissioningStep(progress)
                if (protocol === 'matter' && progress.status === 'completed') {
                    setExpiresAt(Date.now() + MATTER_CONNECTED_WAIT_MS)
                    void absorbMatterJoins()
                }
                // A failed step ends the pairing view on its own, without
                // waiting for the older failed interview, which never comes
                // over Relay.
                if (
                    progress.status === 'failed' &&
                    discoveredDevicesRef.current.length === 0
                ) {
                    setError(
                        new Error(
                            `${commissioningFailedStepLabel(progress.step)} ${commissioningFailureGuidance(progress.reason)}`
                        )
                    )
                    void stopPairingRadiosRef.current()
                    setPhase('error')
                    setExpiresAt(null)
                }
            }

            if (event.type === 'interview') {
                setInterviews((current) => {
                    const next = current.filter(
                        (item) => item.externalId !== event.externalId
                    )
                    return [
                        ...next,
                        {
                            externalId: event.externalId,
                            status: event.status,
                            error: event.error,
                            message: event.message,
                        },
                    ]
                })
                if (event.status === 'failed') {
                    const alreadyJoined =
                        discoveredDevicesRef.current.length > 0 ||
                        commissionConnected()
                    if (event.externalId === 'commissioning' && alreadyJoined) {
                        return
                    }
                    // The failed step came first and says more.
                    if (
                        event.externalId === 'commissioning' &&
                        commissioningStepRef.current?.status === 'failed'
                    ) {
                        return
                    }
                    setError(
                        new Error(
                            event.error ??
                                'Put the device back in pairing mode and try again.'
                        )
                    )
                    void stopPairingRadiosRef.current()
                    setPhase('error')
                    setExpiresAt(null)
                }
            }

            if (event.type === 'deviceJoined') {
                const joinedProtocol = event.device.protocol
                if (
                    protocol === 'matter' &&
                    joinedProtocol !== undefined &&
                    joinedProtocol !== 'matter'
                ) {
                    return
                }
                setDiscoveredDevices((current) => {
                    const next = current.filter(
                        (device) => device.id !== event.device.id
                    )
                    const updated = [...next, event.device]
                    discoveredDevicesRef.current = updated
                    return updated
                })
                if (protocol === 'matter') {
                    void absorbMatterJoins()
                }
            }

            if (event.type === 'resync' && protocol === 'matter') {
                void absorbMatterJoins()
            }
        })
    }, [absorbMatterJoins, connection, phase, protocol])

    // Over Relay the Controller pushes no `deviceJoined` events, so Zigbee
    // joins are found by polling the Device list against the Devices that
    // were there when the network opened (ADR-0034).
    useEffect(() => {
        if (
            phase !== 'discovering' ||
            protocol !== 'zigbee' ||
            status.mode !== 'relay'
        ) {
            return
        }
        let known: Set<string> | null = null
        let cancelled = false
        const poll = async () => {
            try {
                const devices = await getDevices()
                if (cancelled) return
                if (known === null) {
                    known = new Set(devices.map((device) => device.id))
                    return
                }
                const before = known
                const joined = devices.filter(
                    (device) =>
                        !before.has(device.id) && device.protocol !== 'matter'
                )
                if (joined.length === 0) return
                setDiscoveredDevices((current) => {
                    const seen = new Set(current.map((device) => device.id))
                    const next = [
                        ...current,
                        ...joined.filter((device) => !seen.has(device.id)),
                    ]
                    discoveredDevicesRef.current = next
                    return next
                })
            } catch {
                // A dropped poll is retried on the next tick.
            }
        }
        void poll()
        const timer = setInterval(() => void poll(), RELAY_JOIN_POLL_MS)
        return () => {
            cancelled = true
            clearInterval(timer)
        }
    }, [getDevices, phase, protocol, status.mode])

    useEffect(() => {
        if (phase !== 'discovering' || protocol !== 'matter') return
        void absorbMatterJoins()
        const timer = setInterval(() => void absorbMatterJoins(), 2_000)
        return () => clearInterval(timer)
    }, [absorbMatterJoins, phase, protocol])

    useEffect(() => {
        if (phase !== 'discovering' || expiresAt === null) return

        const updateCountdown = () => {
            const remaining = Math.max(
                0,
                Math.ceil((expiresAt - Date.now()) / 1000)
            )
            setSecondsRemaining(remaining)
            if (remaining === 0 && discoveredDevices.length === 0) {
                setExpiresAt(null)
                if (protocol === 'matter') {
                    const attempt = pairingAttemptRef.current
                    void (async () => {
                        const joined = await absorbMatterJoins()
                        if (!isCurrentPairingAttempt(attempt)) return
                        if (joined.length > 0) return
                        if (phaseRef.current !== 'discovering') return
                        if (discoveredDevicesRef.current.length > 0) return
                        if (commissionConnected()) {
                            void stopPairingRadios()
                            setError(
                                new Error(
                                    'The device connected but did not appear on the controller.'
                                )
                            )
                            setPhase('error')
                            return
                        }
                        void stopPairingRadios()
                        setError(
                            new Error(
                                'Pairing timed out. Put the device back in pairing mode and keep it near the controller.'
                            )
                        )
                        setPhase('error')
                    })()
                    return
                }
                void stopPairingRadios()
                setError(new Error('The pairing window expired'))
                setPhase('error')
            }
        }

        updateCountdown()
        const timer = setInterval(updateCountdown, 1000)
        return () => clearInterval(timer)
    }, [
        phase,
        expiresAt,
        discoveredDevices.length,
        protocol,
        absorbMatterJoins,
        stopPairingRadios,
    ])

    const reset = useCallback(() => {
        beginPairingAttempt()
        void stopPairingRadios()
        setProtocol('zigbee')
        setPairingKind('unset')
        setMatterStep(null)
        setPhase('idle')
        setInterviews([])
        setDiscoveredDevices([])
        setSelectedDevice(null)
        setRooms([])
        setRoomsLoading(false)
        setRoomsError(null)
        setError(null)
        setExpiresAt(null)
        setSecondsRemaining(0)
        setCommissionProgress(null)
        setCommissioningStep(null)
        lastMatterRequest.current = null
        knownDeviceIds.current = new Set()
    }, [stopPairingRadios])

    const chooseMatter = useCallback(() => {
        setPairingKind('matter')
        setProtocol('matter')
        setMatterStep('ready')
        setError(null)
    }, [])

    useEffect(() => {
        if (pairingKind !== 'matter' || status.mode !== 'lan') return
        let current = true
        getMatterWifi()
            .catch(() => ({ configured: false }))
            .then((wifi) => {
                if (current) setSavedWifi(wifi)
            })
        return () => {
            current = false
        }
    }, [getMatterWifi, pairingKind, status.mode])

    const chooseZigbee = useCallback(() => {
        setPairingKind('zigbee')
        setProtocol('zigbee')
        setMatterStep(null)
        setError(null)
    }, [])

    const startDiscovery = useCallback(async () => {
        setProtocol('zigbee')
        setPairingKind('zigbee')
        setError(null)
        setInterviews([])
        setDiscoveredDevices([])
        setSelectedDevice(null)
        setPhase('discovering')

        try {
            const result = await permitJoin(180)
            setExpiresAt(Date.now() + result.seconds * 1000)
            setSecondsRemaining(result.seconds)
        } catch (err) {
            setError(toError(err))
            setPhase('error')
        }
    }, [permitJoin])

    const startMatterCommission = useCallback(
        async (request: CommissionRequest) => {
            const attempt = beginPairingAttempt()
            setProtocol('matter')
            setPairingKind('matter')
            setError(null)
            try {
                // Without this list an old Device would look newly joined.
                const existing = await getDevices()
                if (!isCurrentPairingAttempt(attempt)) return
                knownDeviceIds.current = new Set(
                    existing.map((device) => device.id)
                )
                // Reading the list can move the connection to Relay.
                const { mode } = connection.getStatus()
                if (mode !== 'lan') {
                    throw new Error(
                        mode === 'relay'
                            ? 'Matter pairing needs the Home network. Connect to it and try again.'
                            : 'The Controller can’t be reached. Nothing was started.'
                    )
                }
            } catch (err) {
                if (!isCurrentPairingAttempt(attempt)) return
                setError(toError(err))
                setPhase('error')
                return
            }

            lastMatterRequest.current = request
            setMatterStep('connecting')
            setError(null)
            setInterviews([])
            setDiscoveredDevices([])
            setSelectedDevice(null)
            setPhase('discovering')
            setCommissionProgress({
                stage: 'looking',
                message: 'Looking for your device',
            })
            setCommissioningStep(null)
            setExpiresAt(Date.now() + MATTER_CONNECT_MS)
            setSecondsRemaining(MATTER_CONNECT_MS / 1000)

            try {
                await commissionMatter(request)
                if (!isCurrentPairingAttempt(attempt)) return
                await absorbMatterJoins()
            } catch (err) {
                if (!isCurrentPairingAttempt(attempt)) return
                void stopPairingRadios()
                setError(toError(err))
                setPhase('error')
            }
        },
        [
            absorbMatterJoins,
            commissionMatter,
            connection,
            getDevices,
            stopPairingRadios,
        ]
    )

    const selectDevice = useCallback(
        async (device: Device) => {
            setSelectedDevice(device)
            setPhase('configuring')
            setExpiresAt(null)
            setRoomsLoading(true)
            setRoomsError(null)

            try {
                setRooms(await getRooms())
            } catch (err) {
                setRoomsError(toError(err))
            } finally {
                setRoomsLoading(false)
            }
        },
        [getRooms]
    )

    useEffect(() => {
        if (phase !== 'discovering' || protocol !== 'matter') return
        if (discoveredDevices.length < 1) return
        const known = knownDeviceIds.current
        const unknown = discoveredDevices.filter(
            (device) => !known.has(device.id)
        )
        const device = unknown.at(-1) ?? discoveredDevices.at(-1)
        if (device === undefined) return
        void selectDevice(device)
    }, [discoveredDevices, phase, protocol, selectDevice])

    const configureDevice = useCallback(
        async (input: PatchDeviceRequest) => {
            if (!selectedDevice) {
                throw new Error('Select a device before configuring it')
            }

            setError(null)
            setPhase('saving')
            try {
                const updated = await patchDevice(selectedDevice.id, input)
                setSelectedDevice(updated)
                setPhase('success')
                return updated
            } catch (err) {
                const nextError = toError(err)
                setError(nextError)
                setPhase('configuring')
                throw nextError
            }
        },
        [patchDevice, selectedDevice]
    )

    return {
        phase,
        status,
        protocol,
        pairingKind,
        matterStep,
        interviews,
        discoveredDevices,
        selectedDevice,
        rooms,
        roomsLoading,
        roomsError,
        error,
        secondsRemaining,
        commissionProgress,
        commissioningStep,
        matterNeedsHomeNetwork: status.mode === 'relay',
        savedWifi,
        chooseMatter,
        chooseZigbee,
        setMatterStep,
        startDiscovery,
        startMatterCommission,
        selectDevice,
        configureDevice,
        reset,
    }
}

function toError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value))
}

function isMatterJoinCandidate(
    device: Device,
    known: Set<string>,
    connected: boolean
): boolean {
    if (device.protocol === 'matter') return true
    if (device.protocol !== undefined) return false
    return connected || !known.has(device.id)
}
