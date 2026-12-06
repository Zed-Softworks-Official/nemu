import {
    type AccessClient,
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    ApiError,
    type ApplyUpdateResponse,
    type AssignRoomRequest,
    type Automation,
    type AutomationAttention,
    type AutomationInput,
    type AutomationRun,
    type AutomationRunsPage,
    type AutomationSummary,
    type BackupKeyReply,
    type BackupList,
    type BeginRestoreRequest,
    CapabilitySession,
    type CapabilityView,
    type CloudBackupStatus,
    type CloudRestoreProgress,
    type CommandResult,
    type CommissionRequest,
    type CommissionResponse,
    type ConnectionStatus,
    type CreateRoomRequest,
    type Device,
    type DeviceCommand,
    type DeviceEvent,
    type DeviceStateFields,
    type HealthTrend,
    type HistoryQuery,
    type HistoryQueryRead,
    type HomeLocation,
    type HomeMeterDesignation,
    type HomeMeterDesignationSelection,
    type HomeTimezone,
    type HouseholdMember,
    type LanUpdateStatus,
    type LocalBackupPiece,
    type LocalReleaseStatus,
    MAINTENANCE_ERROR_CODE,
    type MatterWifiResponse,
    type MembershipRole,
    NOT_CONNECTED_ERROR_CODE,
    type PatchDeviceRequest,
    type PatchOutletRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    RELAY_DISCONNECTED_ERROR_CODE,
    type ReleaseChannel,
    type RenameDeviceRequest,
    type RenameRoomRequest,
    type RestoreCloudBackupRequest,
    type RestoreOutcome,
    type RestorePiece,
    type RestorePieceAnswer,
    type RestoreUpload,
    type Room,
    type SaveMatterWifiRequest,
    type ServiceLogRequest,
    type ServiceLogSnapshot,
    type SessionResponse,
    type SwitchReleaseChannelResponse,
    type SystemStatus,
    serviceLogErrorCode,
    statusFromMode,
    type UpdateKind,
    type UpdateStatusResponse,
} from '@nemu/protocol'
import type { ConvexReactClient } from 'convex/react'
import { ZodError } from 'zod'
import {
    type AccessClientKeyStore,
    keysRefused,
    type PairAgainReason,
    pairAgainReason,
    SignedRefusal,
} from './access-client-keys.ts'
import { type BackupKeyStore, syncBackupKey } from './backup-key.ts'
import {
    type ChannelHandoffGrant,
    type ChannelHandoffOffer,
    channelHandoffGrant,
} from './channel-handoff.ts'
import { getRememberedControllerId, webUpdateMemoryStore } from './storage.ts'
import { EnvelopeClient } from './transports/envelope-client.ts'
import { type LocalLink, LocalLinkCarrier } from './transports/local-link.ts'
import {
    convexLocalLinkSetup,
    type LocalLinkSetupApi,
    openUpdaterLink,
    openWebRtcLink,
} from './transports/local-link-open.ts'
import { type RelayApi, RelayTransport } from './transports/relay.ts'
import type {
    ControllerTransport,
    ServiceLogTail,
    ServiceLogTailListener,
} from './transports/types.ts'
import type { UpdaterLink } from './transports/updater-link.ts'
import {
    type FollowedUpdate,
    UpdateFollower,
    type UpdateMemoryStore,
} from './update-follower.ts'

/** Transport methods behind the `automations` feature. */
type AutomationRequest =
    | 'listDeviceStateFields'
    | 'listAutomations'
    | 'getAutomation'
    | 'createAutomation'
    | 'updateAutomation'
    | 'deleteAutomation'
    | 'setAutomationEnabled'
    | 'runAutomationNow'
    | 'listAutomationRuns'
    | 'getAutomationAttention'
    | 'getHomeTimezone'
    | 'setHomeTimezone'
    | 'getHomeLocation'
    | 'setHomeLocation'
    | 'clearHomeLocation'

function unsupported(operation: string): ApiError {
    return new ApiError(
        'unsupported_action',
        `${operation} is not supported by this Controller. Update the Controller.`
    )
}

/**
 * How the connection reaches Controllers: a Local link, or the Convex
 * Relay. Tests pass a fake Controller here (see `@nemu/controller/testing`).
 */
export type ControllerConnectors = {
    /**
     * The Local link transport for this Home, or null when this client
     * cannot open one. Defaults to the envelope client over `openLocalLink`.
     */
    createLocalLinkTransport: (options: {
        controllerId: string
        /** This client's Access Client ID. */
        accessClientId: string
        /** Aborts opening the link, or closes the link once open. */
        signal: AbortSignal
    }) => ControllerTransport | null
    /**
     * Returns null when Relay is not configured. The default Relay
     * transport seals with `accessClientKeyStore`.
     */
    createRelayTransport: (options: {
        controllerId: string
        /** This client's Access Client ID. */
        accessClientId: string
    }) => ControllerTransport | null
    /**
     * Whether this device is on the Home network even though no Controller
     * answered there. A client without it, or without a signal, reports
     * `unknown`.
     */
    onHomeNetwork?: () => Promise<HomeNetworkReach>
    /**
     * The Updater's plain-HTTP Update status on 6369, where there is no
     * Updater link, as in the app, which knows where its Local link opened.
     */
    readUpdaterStatus?: (options: {
        controllerId: string
    }) => Promise<LanUpdateStatus>
    /**
     * Opens a Local link to the Controller (ADR-0044), or rejects once
     * `signal` aborts. Without it the connection never tries one. The
     * browser's default opens a WebRTC link through the Convex setup
     * mailbox; the app passes one that opens its WebSocket.
     */
    openLocalLink?: (options: {
        controllerId: string
        signal: AbortSignal
    }) => Promise<LocalLink>
    /**
     * Opens the browser's link to the Updater (ADR-0044), with `exchange`
     * carrying the offer to Core over the Local link. With it, the Update
     * follower reads the Updater link; without it, as in the app, it reads
     * the Updater's plain-HTTP status. The default opens a WebRTC link where
     * the platform has one.
     */
    openUpdaterLink?: (options: {
        controllerId: string
        exchange: (offer: string) => Promise<unknown>
        signal: AbortSignal
    }) => Promise<UpdaterLink>
}

/**
 * This client must pair again at home: it holds no keys for the Home, or the
 * Controller no longer knows or has revoked its Access Client.
 */
export type PairingLoss = {
    controllerId: string
    reason: PairAgainReason
}

export type ControllerConnectionOptions = {
    convex?: ConvexReactClient
    relayApi?: RelayApi
    /**
     * This client's Access Client keys and pinned Controller keys. The
     * connection authorizes with them only: every request is a sealed
     * envelope, on a Local link or the Relay (ADR-0001, ADR-0044).
     */
    accessClientKeyStore: AccessClientKeyStore
    /**
     * Where this client keeps its Home's Backup key (ADR-0050). With it, the
     * connection brings the key up to date each time it reaches the Home on
     * a Local link: an Owner's client keeps the current one, any other
     * drops what it held.
     */
    backupKeyStore?: BackupKeyStore
    /** How often to try again while on the Relay or offline. */
    reprobeIntervalMs?: number
    /**
     * The Convex setup mailbox (`setup:postOffer`, `setup:answer`). With
     * `convex`, the browser opens WebRTC Local links through it.
     */
    localLinkSetupApi?: LocalLinkSetupApi
    /**
     * How long a Local link may take to open and first answer, together,
     * before the Relay. Default 3 s; the app, which finds its Controller by
     * mDNS first, passes longer.
     */
    localLinkTimeoutMs?: number
    /**
     * Starts the Local link timeout as a signal that aborts when it runs
     * out. Default `AbortSignal.timeout`.
     */
    localLinkDeadline?: (timeoutMs: number) => AbortSignal
    /** How often to retry a Local link while on the Relay. Default 60 s. */
    localLinkRetryMs?: number
    /**
     * The selected Home, whose keys the connection uses. Without it the
     * connection uses the Home this browser last paired with.
     */
    controllerId?: string | null
    /**
     * When set, relay is skipped until this returns true. The local socket
     * still connects. Callers use it so `relay:send` waits for Convex auth.
     */
    relayAllowed?: () => boolean
    /**
     * Keeps the last-seen Update across app restarts. Defaults to
     * `localStorage` where there is one, else memory only.
     */
    updateMemoryStore?: UpdateMemoryStore
    connectors?: Partial<ControllerConnectors>
}

/**
 * Neither a Local link nor the Relay reached the Controller. Says what this device itself
 * reaches, so a user can tell their own network problem from the Controller's.
 */
export type ControllerUnreachable = {
    homeNetwork: HomeNetworkReach
    relay: boolean
}

/** Whether this device is on the Home network, or `unknown` without a signal. */
export type HomeNetworkReach = 'reached' | 'unreached' | 'unknown'

type StatusListener = (status: ConnectionStatus) => void
type PairingLossListener = (loss: PairingLoss | null) => void
type UnreachableListener = (unreachable: ControllerUnreachable | null) => void

/**
 * How a try to attach over Relay ended. `unpaired`: this client holds no
 * usable keys for the Home, or the Controller refused them, so Relay was
 * never a way to reach it.
 */
type RelayAttempt =
    | 'attached'
    | 'controllerSilent'
    | 'relayUnreached'
    | 'unpaired'

/**
 * Owns path selection (ADR-0044): a Local link first, the Convex Relay
 * when none opens in time, and back to a Local link once one opens.
 */
export class ControllerConnection {
    private status: ConnectionStatus = statusFromMode('probing')
    private transport: ControllerTransport | null = null
    private readonly statusListeners = new Set<StatusListener>()
    private readonly eventListeners = new Set<(event: DeviceEvent) => void>()
    private eventUnsub: (() => void) | null = null
    private backgroundErrorUnsub: (() => void) | null = null
    private reprobeTimer: ReturnType<typeof setInterval> | null = null
    /** The Membership role `getSession` last reported. */
    private seenRole: SessionResponse['role'] | null = null
    private readonly options: ControllerConnectionOptions
    private started = false
    /**
     * The connection attempt in flight. A newer attempt or `stop()` aborts
     * it, and an aborted attempt attaches nothing.
     */
    private attempt: AbortController | null = null
    private readonly capabilitySession = new CapabilitySession()
    private readonly connectors: ControllerConnectors
    private readonly updates: UpdateFollower
    private pairingLoss: PairingLoss | null = null
    private readonly pairingLossListeners = new Set<PairingLossListener>()
    private unreachable: ControllerUnreachable | null = null
    private readonly unreachableListeners = new Set<UnreachableListener>()
    /** Clearing refused keys, which `connect` waits for. */
    private clearingKeys: Promise<void> | null = null
    /** When a Local link was last tried, in ms; never at first. */
    private localLinkTriedAt = Number.NEGATIVE_INFINITY
    /** The browser's Updater link, kept open while Core is reachable. */
    private updaterLink: UpdaterLink | null = null
    private updaterLinkOpening: AbortController | null = null
    private closedUnsub: (() => void) | null = null

    constructor(options: ControllerConnectionOptions) {
        this.options = options
        this.connectors = {
            createLocalLinkTransport: (link) => this.localLinkTransport(link),
            createRelayTransport: ({ controllerId }) => {
                const { convex, relayApi, accessClientKeyStore } = this.options
                if (!convex || !relayApi) return null
                return new RelayTransport({
                    convex,
                    api: relayApi,
                    controllerId,
                    keyStore: accessClientKeyStore,
                })
            },
            openLocalLink: browserLocalLink(options),
            openUpdaterLink: browserUpdaterLink(),
            ...options.connectors,
        }
        this.updates = new UpdateFollower({
            store: options.updateMemoryStore ?? webUpdateMemoryStore(),
            source: {
                controllerId: () => this.activeControllerId(),
                readReleaseStatus: () => this.readReleaseStatus(),
                probeLan: () => this.readUpdaterStatus(),
                readRole: async () => (await this.getSession()).role,
            },
        })
    }

    private get selectedControllerId(): string | null {
        return this.options.controllerId ?? null
    }

    private activeControllerId(): string | null {
        return this.selectedControllerId ?? getRememberedControllerId()
    }

    private get keyStore(): AccessClientKeyStore {
        return this.options.accessClientKeyStore
    }

    getStatus(): ConnectionStatus {
        return this.status
    }

    subscribeStatus(cb: StatusListener): () => void {
        this.statusListeners.add(cb)
        cb(this.status)
        return () => {
            this.statusListeners.delete(cb)
        }
    }

    /** Why this client must pair again at home, or null. */
    getPairingLoss(): PairingLoss | null {
        return this.pairingLoss
    }

    subscribePairingLoss(cb: PairingLossListener): () => void {
        this.pairingLossListeners.add(cb)
        cb(this.pairingLoss)
        return () => {
            this.pairingLossListeners.delete(cb)
        }
    }

    /** Set while no path reaches the Controller, else null. */
    getUnreachable(): ControllerUnreachable | null {
        return this.unreachable
    }

    subscribeUnreachable(cb: UnreachableListener): () => void {
        this.unreachableListeners.add(cb)
        cb(this.unreachable)
        return () => {
            this.unreachableListeners.delete(cb)
        }
    }

    subscribeEvents(cb: (event: DeviceEvent) => void): () => void {
        this.eventListeners.add(cb)
        return () => {
            this.eventListeners.delete(cb)
        }
    }

    /**
     * Access Client approval requests as they are created, decided or
     * expire, pushed on the capability watch. Core sends them only to
     * eligible approvers; one missed is still in `listAccessClientApprovals`.
     */
    subscribeAccessClientApprovals(
        cb: (approval: AccessClientApproval) => void
    ): () => void {
        return this.subscribeEvents((event) => {
            if (event.type === 'accessClientApproval') cb(event.approval)
        })
    }

    getCapabilityView(): CapabilityView | null {
        return this.capabilitySession.view()
    }

    subscribeCapabilityView(
        cb: (view: CapabilityView | null) => void
    ): () => void {
        return this.capabilitySession.subscribe(cb)
    }

    async start(): Promise<void> {
        if (this.started) return
        this.started = true
        this.startReprobeLoop()
        await this.updates.resume()
        await this.reprobe()
    }

    stop(): void {
        this.started = false
        this.attempt?.abort()
        this.attempt = null
        if (this.reprobeTimer) {
            clearInterval(this.reprobeTimer)
            this.reprobeTimer = null
        }
        this.updates.stop()
        this.closeUpdaterLink()
        this.teardownTransport()
        this.setUnreachable(null)
        this.setStatus(statusFromMode('offline'))
    }

    /** Connects again from scratch. A stopped connection stays stopped. */
    async reprobe(): Promise<void> {
        await this.runAttempt((signal) => {
            this.setStatus(statusFromMode('probing'))
            return this.connect(signal)
        })
    }

    /**
     * Convex auth became ready. An attempt still under way spent part of its
     * Local link timeout waiting for it, so it starts over with its full time
     * rather than failing and leaving the client offline until the next tick.
     */
    async authReady(): Promise<void> {
        if (this.status.mode === 'lan' || this.status.mode === 'relay') return
        await this.reprobe()
    }

    /**
     * Runs `work` as the only connection attempt, aborting the one before.
     * Does nothing once stopped.
     */
    private async runAttempt(
        work: (signal: AbortSignal) => Promise<void>
    ): Promise<void> {
        if (!this.started) return
        this.attempt?.abort()
        const attempt = new AbortController()
        this.attempt = attempt
        try {
            await work(attempt.signal)
        } finally {
            if (this.attempt === attempt) this.attempt = null
        }
    }

    private async connect(signal: AbortSignal): Promise<void> {
        if (!(await this.recoveredFromPairingLoss())) {
            this.goOffline(signal)
            return
        }
        if (await this.attachLocalLink(signal)) return
        if (signal.aborted) return
        void this.updates.suspect()
        await this.settleWithoutLocalLink(
            signal,
            await this.attachRelay(signal)
        )
    }

    private goOffline(signal: AbortSignal): void {
        if (signal.aborted) return
        if (this.status.mode === 'offline' && !this.transport) return
        this.teardownTransport()
        this.setStatus(statusFromMode('offline'))
    }

    /**
     * After no Local link attached: done if Relay did, otherwise offline,
     * and unreachable when this client could have reached the Controller.
     */
    private async settleWithoutLocalLink(
        signal: AbortSignal,
        relay: RelayAttempt
    ): Promise<void> {
        if (relay === 'attached') return
        if (relay === 'unpaired') {
            if (!signal.aborted) this.setUnreachable(null)
            return this.goOffline(signal)
        }
        const homeNetwork = await this.homeNetworkReach()
        if (signal.aborted) return
        this.setUnreachable({
            homeNetwork,
            relay: relay === 'controllerSilent',
        })
        this.goOffline(signal)
    }

    private async homeNetworkReach(): Promise<HomeNetworkReach> {
        const check = this.connectors.onHomeNetwork
        if (!check) return 'unknown'
        return check().catch(() => 'unknown' as const)
    }

    async getDevices(): Promise<Device[]> {
        if (!this.transport) throw notConnected('Not connected to the Home')
        try {
            return await this.transport.getDevices()
        } catch (err) {
            if (this.status.mode === 'lan') {
                await this.fallbackToRelayOrOffline()
            }
            throw err
        }
    }

    async sendCommand(cmd: DeviceCommand): Promise<CommandResult> {
        if (!this.transport) throw notConnected('Not connected to the Home')
        try {
            const result = await this.transport.sendCommand(cmd)
            if (result.error?.code === MAINTENANCE_ERROR_CODE) {
                this.updates.checkForUpdate()
            }
            return result
        } catch (err) {
            // The Controller answered, so this path works. A refused Command
            // for one Device must not take down control of the whole Home.
            if (err instanceof ApiError && err.status !== undefined) {
                if (err.code === MAINTENANCE_ERROR_CODE) {
                    this.updates.checkForUpdate()
                }
                throw err
            }
            if (this.status.mode === 'lan') {
                await this.fallbackToRelayOrOffline()
            } else if (this.status.mode === 'relay') {
                this.teardownTransport()
                this.setStatus(statusFromMode('offline'))
            }
            throw err
        }
    }

    /*
     * Zigbee commissioning works on a Local link and over Relay for every
     * Membership (ADR-0034). Starting Matter commissioning, and Matter
     * Wi-Fi, need a Local link: pairing codes and Wi-Fi credentials do not
     * cross the Relay (ADR-0044, until NEM-98). Like setup, commissioning
     * never queues: it needs a live connection.
     */
    async permitJoin(seconds: number): Promise<PermitJoinResponse> {
        const transport = this.requireConnectedTransport('Device pairing')
        if (!transport.permitJoin) {
            throw new Error(
                'Device pairing is not supported by this controller'
            )
        }
        return await transport.permitJoin(seconds)
    }

    async commissionMatter(
        request: CommissionRequest
    ): Promise<CommissionResponse> {
        const transport = this.requireHomeNetworkTransport('Matter pairing')
        if (!transport.commissionMatter) {
            throw new Error(
                'Matter pairing is not supported by this controller'
            )
        }
        return await transport.commissionMatter(request)
    }

    async cancelMatterCommission(): Promise<CommissionResponse> {
        const transport = this.requireConnectedTransport('Matter pairing')
        if (!transport.cancelMatterCommission) {
            throw new Error(
                'Matter pairing is not supported by this controller'
            )
        }
        return await transport.cancelMatterCommission()
    }

    async getMatterWifi(): Promise<MatterWifiResponse> {
        const transport = this.requireHomeNetworkTransport('Matter pairing')
        if (!transport.getMatterWifi) {
            throw new Error(
                'Matter pairing is not supported by this controller'
            )
        }
        return await transport.getMatterWifi()
    }

    async saveMatterWifi(
        request: SaveMatterWifiRequest
    ): Promise<MatterWifiResponse> {
        const transport = this.requireHomeNetworkTransport('Matter pairing')
        if (!transport.saveMatterWifi) {
            throw new Error(
                'Matter pairing is not supported by this controller'
            )
        }
        return await transport.saveMatterWifi(request)
    }

    async getRooms(): Promise<Room[]> {
        const transport = this.requireConnectedTransport('Room loading')
        if (!transport.getRooms) {
            throw new Error('Rooms are not supported by this controller')
        }
        return await transport.getRooms()
    }

    /** Device and Room setup works the same on a Local link and over Relay. */
    async renameDevice(request: RenameDeviceRequest): Promise<Device> {
        const transport = this.requireSetupTransport()
        if (!transport.renameDevice) throw unsupported('Renaming Devices')
        return await transport.renameDevice(request)
    }

    /** Assign a Device, or one Component with `componentId`, to a Room. */
    async assignRoom(request: AssignRoomRequest): Promise<Device> {
        const transport = this.requireSetupTransport()
        if (!transport.assignRoom) throw unsupported('Assigning Rooms')
        return await transport.assignRoom(request)
    }

    /** Remove a Device. The Controller keeps a Device tombstone. */
    async removeDevice(deviceId: string): Promise<void> {
        const transport = this.requireSetupTransport()
        if (!transport.removeDevice) throw unsupported('Removing Devices')
        await transport.removeDevice(deviceId)
    }

    async createRoom(request: CreateRoomRequest): Promise<Room> {
        const transport = this.requireSetupTransport()
        if (!transport.createRoom) throw unsupported('Creating Rooms')
        return await transport.createRoom(request)
    }

    async renameRoom(request: RenameRoomRequest): Promise<Room> {
        const transport = this.requireSetupTransport()
        if (!transport.renameRoom) throw unsupported('Renaming Rooms')
        return await transport.renameRoom(request)
    }

    async patchRoom(roomId: string, patch: PatchRoomRequest): Promise<Room> {
        const transport = this.requireSetupTransport()
        if (!transport.patchRoom) throw unsupported('Updating Rooms')
        return await transport.patchRoom(roomId, patch)
    }

    /**
     * Delete a Room and move its Devices and Components to
     * `destinationRoomId`, or to No Room when it is `null`, in one step.
     */
    async deleteRoom(
        roomId: string,
        destinationRoomId: string | null
    ): Promise<void> {
        const transport = this.requireSetupTransport()
        if (!transport.deleteRoom) throw unsupported('Deleting Rooms')
        await transport.deleteRoom(roomId, destinationRoomId)
    }

    async patchDevice(
        deviceId: string,
        patch: PatchDeviceRequest
    ): Promise<Device> {
        const transport = this.requireSetupTransport()
        if (!transport.patchDevice) throw unsupported('Device configuration')
        return await transport.patchDevice(deviceId, patch)
    }

    async patchOutlet(
        deviceId: string,
        outletId: string,
        patch: PatchOutletRequest
    ): Promise<void> {
        const transport = this.transport
        if (!transport?.patchOutlet) {
            throw new Error('Outlet renaming requires a Home connection')
        }
        await transport.patchOutlet(deviceId, outletId, patch)
    }

    async forgetDevice(deviceId: string): Promise<void> {
        await this.removeDevice(deviceId)
    }

    /**
     * Returns the active History view. The connection does not retain the
     * series after this promise settles.
     */
    async queryHistory(query: HistoryQuery): Promise<HistoryQueryRead> {
        const transport = this.requireConnectedTransport('Energy History')
        return await transport.queryHistory(query)
    }

    async getHomeMeterDesignation(): Promise<HomeMeterDesignation | null> {
        const transport = this.requireConnectedTransport('Home meter')
        return await transport.getHomeMeterDesignation()
    }

    async designateHomeMeter(
        selection: HomeMeterDesignationSelection
    ): Promise<HomeMeterDesignation> {
        const transport = this.requireConnectedTransport('Home meter')
        return await transport.designateHomeMeter(selection)
    }

    /**
     * The caller's Membership role for this session, on a Local link or over Relay.
     * Use it only to decide what to show; the Controller still enforces
     * every permission.
     */
    async getSession(): Promise<SessionResponse> {
        const transport = this.requireConnectedTransport('Membership role')
        if (!transport.getSession) {
            throw new Error(
                'Membership role is not supported by this controller'
            )
        }
        const session = await transport.getSession()
        this.noticeRole(session.role)
        return session
    }

    /**
     * A role other than the one seen last, as when an Owner promotes or
     * demotes this Account while it is away, brings the Backup key up to
     * date: a new Owner gets it, a former one drops it.
     */
    private noticeRole(role: SessionResponse['role']): void {
        const before = this.seenRole
        this.seenRole = role
        const controllerId = this.activeControllerId()
        if (before !== null && before !== role && controllerId) {
            this.keepBackupKey(controllerId)
        }
    }

    /**
     * The full Release status, which waits for the channel manifest. With
     * `onLocalStatus`, the local Release status is also read, and reported
     * if it arrives first. A Controller that predates it reports nothing
     * early.
     */
    async getReleaseStatus(options?: {
        onLocalStatus?: (local: LocalReleaseStatus) => void
    }): Promise<UpdateStatusResponse> {
        const transport = this.requireConnectedTransport('Installed Release')
        if (!transport.getReleaseStatus) {
            throw new Error(
                'Installed Release is not supported by this controller'
            )
        }
        let fullStatusArrived = false
        const onLocalStatus = options?.onLocalStatus
        if (onLocalStatus && transport.getLocalReleaseStatus) {
            transport.getLocalReleaseStatus().then(
                (local) => {
                    if (!fullStatusArrived) onLocalStatus(local)
                },
                () => {}
            )
        }
        try {
            const status = await transport.getReleaseStatus()
            if (this.transport === transport) void this.updates.observe(status)
            return status
        } finally {
            fullStatusArrived = true
        }
    }

    private async readReleaseStatus(): Promise<UpdateStatusResponse> {
        try {
            return await this.getReleaseStatus()
        } catch (error) {
            if (controllerAnswered(error)) throw error
            if (this.status.mode === 'lan') {
                await this.fallbackToRelayOrOffline()
            } else if (this.status.mode === 'relay') {
                this.teardownTransport()
                this.setStatus(statusFromMode('offline'))
            }
            throw error
        }
    }

    /**
     * The Updater's status while Core may be down: over the Updater link in
     * the browser, over plain HTTP on 6369 in the app.
     */
    private async readUpdaterStatus(): Promise<LanUpdateStatus | null> {
        if (!this.connectors.openUpdaterLink) {
            const read = this.connectors.readUpdaterStatus
            const controllerId = this.activeControllerId()
            if (!read || !controllerId) return null
            return await read({ controllerId }).catch(() => null)
        }
        this.keepUpdaterLink()
        return (await this.updaterLink?.readStatus()) ?? null
    }

    /**
     * Opens the Updater link through Core unless one is open or opening.
     * Only a Local link to Core can set one up; once Core answers on one
     * again, the next call reopens a link the Updater closed.
     */
    private keepUpdaterLink(): void {
        const open = this.connectors.openUpdaterLink
        const core = this.transport
        const controllerId = this.activeControllerId()
        if (!this.started || !open || !controllerId) return
        if (this.status.mode !== 'lan' || !core?.openUpdaterLink) return
        if (this.updaterLink?.isOpen() || this.updaterLinkOpening) return
        const opening = new AbortController()
        this.updaterLinkOpening = opening
        open({
            controllerId,
            exchange: (offer) =>
                core.openUpdaterLink?.(offer) ??
                Promise.reject(notConnected('Core cannot open the link')),
            signal: opening.signal,
        })
            .then((link) => {
                if (opening.signal.aborted) return link.close()
                this.updaterLink = link
                link.closed.addEventListener(
                    'abort',
                    () => {
                        if (this.updaterLink === link) this.updaterLink = null
                        this.keepUpdaterLink()
                    },
                    { once: true }
                )
            })
            .catch(() => {})
            .finally(() => {
                if (this.updaterLinkOpening === opening) {
                    this.updaterLinkOpening = null
                }
            })
    }

    private closeUpdaterLink(): void {
        this.updaterLinkOpening?.abort()
        this.updaterLinkOpening = null
        const link = this.updaterLink
        this.updaterLink = null
        link?.close()
    }

    /** The Controller's own health, the same for every Membership, on a Local link and over Relay. */
    async getSystemStatus(): Promise<SystemStatus> {
        const transport = this.requireConnectedTransport('System status')
        const read = transport.getSystemStatus?.bind(transport)
        if (!read) {
            throw new Error('System status is not supported by this controller')
        }
        return await this.readingHealth(read)
    }

    /**
     * The stored 24-hour Health trend, or only what is newer than `since`,
     * read a page at a time.
     */
    async getHealthTrend(since?: string): Promise<HealthTrend> {
        const transport = this.requireConnectedTransport('Health trend')
        const read = transport.getHealthTrend?.bind(transport)
        if (!read) {
            throw new Error('Health trend is not supported by this controller')
        }
        const trend: HealthTrend = { samples: [], events: [] }
        let cursor = since
        for (;;) {
            const page = await this.readingHealth(() => read(cursor))
            trend.samples.push(...page.samples)
            trend.events.push(...page.events)
            const last = page.samples.at(-1)
            if (!page.more || !last) return trend
            cursor = last.at
        }
    }

    /** A Service log snapshot, for Owners only, on a Local link or over Relay. */
    async getServiceLog(
        request: ServiceLogRequest
    ): Promise<ServiceLogSnapshot> {
        const transport = this.requireConnectedTransport('Service log')
        const read = transport.getServiceLog?.bind(transport)
        if (!read) {
            throw new Error('Service logs are not supported by this controller')
        }
        return await this.readingHealth(() => read(request))
    }

    /**
     * A live Service log tail, for Owners on a Local link only (ADR-0042,
     * ADR-0044). When the link is lost the tail ends with `lanLost`; it
     * never moves to Relay, where only a snapshot is offered.
     */
    async tailServiceLog(
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): Promise<ServiceLogTail> {
        const transport = this.requireConnectedTransport('Service log tail')
        const tail = transport.tailServiceLog?.bind(transport)
        if (transport.mode !== 'lan' || !tail) {
            throw new ApiError(
                serviceLogErrorCode.tailNeedsLan,
                'Live tail needs the Home network.'
            )
        }
        return await tail(request, listener)
    }

    /**
     * A health read the Controller did not answer leaves the path it took:
     * a Local link falls back to Relay, and either ends unreachable when the
     * Controller answers on neither. A refusal, or a reply this client
     * cannot read, came from a Controller on a working path.
     */
    private async readingHealth<T>(read: () => Promise<T>): Promise<T> {
        try {
            return await read()
        } catch (err) {
            if (controllerAnswered(err)) throw err
            if (this.status.mode === 'lan' || this.status.mode === 'relay') {
                await this.fallbackToRelayOrOffline()
            }
            throw err
        }
    }

    async installRelease(
        platformVersion?: string
    ): Promise<ApplyUpdateResponse> {
        const transport = this.requireConnectedTransport('Install Release')
        if (!transport.installRelease) {
            throw new Error('Install is not supported by this controller')
        }
        return this.expectingUpdate(
            'install',
            await transport.installRelease(platformVersion)
        )
    }

    async rollbackRelease(): Promise<ApplyUpdateResponse> {
        const transport = this.requireConnectedTransport('Roll back Release')
        if (!transport.rollbackRelease) {
            throw new Error('Rollback is not supported by this controller')
        }
        return this.expectingUpdate(
            'rollback',
            await transport.rollbackRelease()
        )
    }

    private expectingUpdate(
        kind: UpdateKind,
        response: ApplyUpdateResponse
    ): ApplyUpdateResponse {
        if (response.started) this.updates.expectUpdate(kind)
        return response
    }

    getFollowedUpdate(): FollowedUpdate {
        return this.updates.current()
    }

    subscribeFollowedUpdate(cb: (update: FollowedUpdate) => void): () => void {
        return this.updates.subscribe(cb)
    }

    async switchReleaseChannel(
        channel: ReleaseChannel
    ): Promise<SwitchReleaseChannelResponse> {
        const transport = this.requireConnectedTransport('Release channel')
        if (!transport.switchReleaseChannel) {
            throw new Error(
                'Release channel is not supported by this controller'
            )
        }
        return await transport.switchReleaseChannel(channel)
    }

    async getMembers(): Promise<HouseholdMember[]> {
        const transport = this.requireConnectedTransport('Household members')
        if (!transport.getMembers) {
            throw new Error(
                'Household members are not supported by this controller'
            )
        }
        return await transport.getMembers()
    }

    async inviteMember(email: string): Promise<HouseholdMember> {
        const transport = this.requireConnectedTransport('Inviting people')
        if (!transport.inviteMember) {
            throw new Error(
                'Inviting people is not supported by this controller'
            )
        }
        return await transport.inviteMember(email)
    }

    /** Owners only. Demoting an Owner makes the next Backup key generation. */
    async setMemberRole(
        memberId: string,
        role: MembershipRole
    ): Promise<HouseholdMember> {
        const transport = this.requireConnectedTransport('Changing roles')
        if (!transport.setMemberRole) throw unsupported('Changing roles')
        return await transport.setMemberRole(memberId, role)
    }

    /**
     * The Home's current Backup key, for an Owner's Access Client to keep
     * (see `syncBackupKey`). On a Local link or over the Relay, whose
     * envelopes Convex can't open.
     */
    async getBackupKey(): Promise<BackupKeyReply> {
        const transport = this.requireConnectedTransport('The Backup key')
        if (!transport.getBackupKey) throw unsupported('The Backup key')
        return await transport.getBackupKey()
    }

    /** Owners only: the records of local Home backups, newest first. */
    async listBackups(): Promise<BackupList> {
        const transport = this.requireConnectedTransport('Backups')
        if (!transport.listBackups) throw unsupported('Backups')
        return await transport.listBackups()
    }

    /** Deletes a local backup's record; the file stays where it was saved. */
    async deleteLocalBackup(backupId: string): Promise<void> {
        const transport = this.requireConnectedTransport('Backups')
        if (!transport.deleteLocalBackup) throw unsupported('Backups')
        await transport.deleteLocalBackup(backupId)
    }

    /**
     * Starts a local Home backup for this client to pull with
     * `readLocalBackup`; see `saveLocalBackup` in `home-backups.ts`. Only on
     * a Local link: the file never goes through Convex.
     */
    async saveLocalBackup(): Promise<{ downloadId: string }> {
        const transport = this.requireHomeNetworkTransport('Saving a backup')
        if (!transport.saveLocalBackup) throw unsupported('Saving a backup')
        return await transport.saveLocalBackup()
    }

    async readLocalBackup(
        downloadId: string,
        offset: number
    ): Promise<LocalBackupPiece> {
        const transport = this.requireHomeNetworkTransport('Saving a backup')
        if (!transport.readLocalBackup) throw unsupported('Saving a backup')
        return await transport.readLocalBackup(downloadId, offset)
    }

    /**
     * Starts restoring a file onto this Controller; see `restoreBackupFile`
     * in `home-backups.ts`. Only on a Local link: neither the file nor its
     * key goes through Convex.
     */
    async beginRestore(request: BeginRestoreRequest): Promise<RestoreUpload> {
        const transport = this.requireHomeNetworkTransport('Restoring a Home')
        if (!transport.beginRestore) throw unsupported('Restoring a Home')
        return await transport.beginRestore(request)
    }

    async uploadRestorePiece(piece: RestorePiece): Promise<RestorePieceAnswer> {
        const transport = this.requireHomeNetworkTransport('Restoring a Home')
        if (!transport.uploadRestorePiece) throw unsupported('Restoring a Home')
        return await transport.uploadRestorePiece(piece)
    }

    /** Owners only: how the last restore ended, or null if none ran. */
    async getRestoreOutcome(): Promise<RestoreOutcome | null> {
        const transport = this.requireConnectedTransport('Restoring a Home')
        if (!transport.getRestoreOutcome) throw unsupported('Restoring a Home')
        return await transport.getRestoreOutcome()
    }

    /**
     * Owners only: Cloud backup's settings, its Last backup, and what
     * Convex keeps (NEM-462). Over the Relay too.
     */
    async getCloudBackupStatus(): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.getCloudBackupStatus) throw unsupported('Cloud backup')
        return await transport.getCloudBackupStatus()
    }

    /** Turns the nightly Cloud backup on or off; off deletes its backups. */
    async setCloudBackup(on: boolean): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.setCloudBackup) throw unsupported('Cloud backup')
        return await transport.setCloudBackup(on)
    }

    /** The nightly time, `HH:MM` in the Home timezone. */
    async setCloudBackupTime(time: string): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.setCloudBackupTime) throw unsupported('Cloud backup')
        return await transport.setCloudBackupTime(time)
    }

    /** Starts a Cloud backup now; it runs in the background. */
    async backUpNow(): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.backUpNow) throw unsupported('Cloud backup')
        return await transport.backUpNow()
    }

    /**
     * Starts restoring a Cloud backup onto this Controller from a download
     * grant made for it; see `restoreCloudBackup` in `cloud-backups.ts`.
     * Only on a Local link: the key never goes through Convex.
     */
    async restoreCloudBackup(
        request: RestoreCloudBackupRequest
    ): Promise<CloudRestoreProgress | null> {
        const transport = this.requireHomeNetworkTransport('Restoring a Home')
        if (!transport.restoreCloudBackup) throw unsupported('Restoring a Home')
        return await transport.restoreCloudBackup(request)
    }

    /** A Cloud backup restore before the Archiver takes it, or null. */
    async getCloudRestoreProgress(): Promise<CloudRestoreProgress | null> {
        const transport = this.requireConnectedTransport('Restoring a Home')
        if (!transport.getCloudRestoreProgress) {
            throw unsupported('Restoring a Home')
        }
        return await transport.getCloudRestoreProgress()
    }

    /**
     * Makes a new Recovery Key and returns it, to show the Owner once. Only
     * on a Local link. The old one stops authorizing Owner recovery, though
     * backup files made before still open with it.
     */
    async replaceRecoveryKey(): Promise<string> {
        const transport = this.requireHomeNetworkTransport(
            'Replacing the Recovery Key'
        )
        if (!transport.replaceRecoveryKey) {
            throw unsupported('Replacing the Recovery Key')
        }
        return await transport.replaceRecoveryKey()
    }

    async removeMember(memberId: string): Promise<void> {
        const transport = this.requireConnectedTransport('Removing people')
        if (!transport.removeMember) {
            throw new Error(
                'Removing people is not supported by this controller'
            )
        }
        await transport.removeMember(memberId)
    }

    /** The Home's Access Clients, each named by its Access Client ID. */
    async listAccessClients(): Promise<AccessClient[]> {
        const transport = this.requireConnectedTransport('Paired devices')
        if (!transport.listAccessClients) {
            throw new Error(
                'Paired devices are not supported by this controller'
            )
        }
        return await transport.listAccessClients()
    }

    async revokeAccessClient(accessClientId: string): Promise<void> {
        const transport = this.requireConnectedTransport('Revoking devices')
        if (!transport.revokeAccessClient) {
            throw new Error(
                'Revoking devices is not supported by this controller'
            )
        }
        await transport.revokeAccessClient(accessClientId)
    }

    /**
     * Pending Access Client approval requests this Access Client may decide,
     * on a Local link or over Relay: its own Membership's, or every Membership's for an
     * Owner (ADR-0039).
     */
    async listAccessClientApprovals(): Promise<AccessClientApproval[]> {
        const transport = this.requireConnectedTransport('Approval requests')
        if (!transport.listAccessClientApprovals) {
            throw new Error(
                'Approval requests are not supported by this controller'
            )
        }
        return await transport.listAccessClientApprovals()
    }

    /**
     * Approves or denies a new Access Client, on a Local link or over Relay. Returns the
     * request as decided; refusals keep Core's code (`approval_not_found`,
     * `approval_not_pending`).
     */
    async decideAccessClientApproval(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval> {
        const transport = this.requireConnectedTransport('Approving devices')
        if (!transport.decideAccessClientApproval) {
            throw new Error(
                'Approving devices is not supported by this controller'
            )
        }
        return await transport.decideAccessClientApproval(approvalId, decision)
    }

    /**
     * Channel handoff (ADR-0046), on a Local link or over Relay: pairs the
     * other dashboard's new Access Client for this Membership, and returns
     * the Controller's reply with the signing key this Access Client pinned,
     * for the new dashboard to collect. Refusals keep Core's code
     * (`channel_handoff_other_account`, `invalid_account_proof`).
     */
    async approveChannelHandoff(
        offer: ChannelHandoffOffer
    ): Promise<ChannelHandoffGrant> {
        const transport = this.requireConnectedTransport('Channel handoff')
        if (!transport.approveChannelHandoff) {
            throw new Error(
                'Channel handoff is not supported by this controller'
            )
        }
        const controllerId = this.activeControllerId()
        const record = controllerId
            ? await this.keyStore.load(controllerId)
            : null
        if (!record) {
            throw notConnected(
                'Channel handoff requires a paired Access Client'
            )
        }
        const paired = await transport.approveChannelHandoff(offer)
        return channelHandoffGrant(paired, record.enrollment)
    }

    /** Access Client revocation: only this Access Client loses access. */
    async revokeCurrentAccessClient(): Promise<void> {
        const transport = this.requireConnectedTransport(
            'Removing this Access Client'
        )
        if (!transport.revokeCurrentAccessClient) {
            throw new Error(
                'Removing this Access Client is not supported by this controller'
            )
        }
        await transport.revokeCurrentAccessClient()
    }

    /**
     * Leaving a Home: the Controller ends the caller's Membership and revokes
     * every Access Client it holds, this one included.
     */
    async leaveHome(): Promise<void> {
        const transport = this.requireConnectedTransport('Leaving the Home')
        if (!transport.leaveHome) {
            throw new Error(
                'Leaving the Home is not supported by this controller'
            )
        }
        await transport.leaveHome()
    }

    /** Setup never queues: it needs a live Local link or Relay connection now. */
    /**
     * Automations (NEM-410) work the same on a Local link and over Relay,
     * for every Membership. Only a Controller whose session announces
     * `automations` serves them; others answer `unsupported_action`.
     */
    async listAutomations(): Promise<AutomationSummary[]> {
        return await this.automationRequest('listAutomations')()
    }

    /**
     * What each Device reports (for State triggers and conditions) and
     * accepts (for actions), so an editor offers only valid choices.
     */
    async listDeviceStateFields(): Promise<DeviceStateFields[]> {
        return await this.automationRequest('listDeviceStateFields')()
    }

    async getAutomation(automationId: string): Promise<Automation> {
        return await this.automationRequest('getAutomation')(automationId)
    }

    async createAutomation(automation: AutomationInput): Promise<Automation> {
        return await this.automationRequest('createAutomation')(automation)
    }

    /** Replaces the whole Automation. Keep trigger ids to keep their history. */
    async updateAutomation(
        automationId: string,
        automation: AutomationInput
    ): Promise<Automation> {
        return await this.automationRequest('updateAutomation')(
            automationId,
            automation
        )
    }

    async deleteAutomation(automationId: string): Promise<void> {
        await this.automationRequest('deleteAutomation')(automationId)
    }

    async setAutomationEnabled(
        automationId: string,
        enabled: boolean
    ): Promise<Automation> {
        return await this.automationRequest('setAutomationEnabled')(
            automationId,
            enabled
        )
    }

    /**
     * Runs the actions now, skipping conditions. Answers once the run
     * starts; an `automationRunFinished` event follows.
     */
    async runAutomationNow(automationId: string): Promise<AutomationRun> {
        return await this.automationRequest('runAutomationNow')(automationId)
    }

    /** Newest first. Pass `nextCursor` back as `cursor` for older runs. */
    async listAutomationRuns(
        automationId: string,
        page?: { cursor?: string; limit?: number }
    ): Promise<AutomationRunsPage> {
        return await this.automationRequest('listAutomationRuns')(
            automationId,
            page
        )
    }

    /** What needs attention for the caller's role. */
    async getAutomationAttention(): Promise<AutomationAttention> {
        return await this.automationRequest('getAutomationAttention')()
    }

    async getHomeTimezone(): Promise<HomeTimezone> {
        return await this.automationRequest('getHomeTimezone')()
    }

    /** Owners only. Applies from the next local midnight once one is set. */
    async setHomeTimezone(timezone: string): Promise<HomeTimezone> {
        return await this.automationRequest('setHomeTimezone')(timezone)
    }

    async getHomeLocation(): Promise<HomeLocation | null> {
        return await this.automationRequest('getHomeLocation')()
    }

    /** Owners only. Rounded to about 1 km before it leaves this device. */
    async setHomeLocation(location: HomeLocation): Promise<HomeLocation> {
        return await this.automationRequest('setHomeLocation')(location)
    }

    /** Owners only. Sun Automations then need attention. */
    async clearHomeLocation(): Promise<void> {
        await this.automationRequest('clearHomeLocation')()
    }

    private automationRequest<K extends AutomationRequest>(
        name: K
    ): NonNullable<ControllerTransport[K]> {
        const transport = this.requireConnectedTransport('Automations')
        const method = transport[name]
        if (!method) throw unsupported('Automations')
        return method.bind(transport) as NonNullable<ControllerTransport[K]>
    }

    private requireSetupTransport(): ControllerTransport {
        return this.requireConnectedTransport('Device and Room setup')
    }

    /** Refuses over Relay before anything is built or sent. */
    /** Brings the Backup key up to date in the background; see `backupKeyStore`. */
    private keepBackupKey(controllerId: string): void {
        const store = this.options.backupKeyStore
        if (!store) return
        syncBackupKey({ connection: this, controllerId, store }).catch(
            (error) => {
                console.warn('Keeping the Backup key failed', error)
            }
        )
    }

    private requireHomeNetworkTransport(
        operation: string
    ): ControllerTransport {
        const transport = this.requireConnectedTransport(operation)
        if (transport.mode !== 'lan') {
            throw new ApiError(
                'unsupported_action',
                `${operation} is not available over Relay. It needs the Home network.`
            )
        }
        return transport
    }

    private requireConnectedTransport(operation: string): ControllerTransport {
        if (
            (this.status.mode !== 'lan' && this.status.mode !== 'relay') ||
            !this.transport
        ) {
            throw notConnected(`${operation} requires a controller connection`)
        }
        return this.transport
    }

    /**
     * Tries a Local link to the active Controller with this client's keys,
     * and attaches it once the Controller answers on it within
     * `localLinkTimeoutMs`.
     */
    private async attachLocalLink(signal: AbortSignal): Promise<boolean> {
        const controllerId = this.activeControllerId()
        if (!controllerId || this.pairingLoss) return false
        const keyStore = this.keyStore
        const record = await keyStore.load(controllerId)
        if (!record) return false
        this.localLinkTriedAt = Date.now()
        const opening = AbortSignal.any([
            signal,
            (this.options.localLinkDeadline ?? AbortSignal.timeout)(
                this.localLinkTimeoutMs()
            ),
        ])
        const created = this.connectors.createLocalLinkTransport({
            controllerId,
            accessClientId: record.enrollment.accessClientId,
            signal: opening,
        })
        if (!created) return false
        const link = this.watchAccess(created)
        const connecting = link.connect()
        try {
            await abortable(connecting, opening)
        } catch {
            link.disconnect()
            // A link that connects after all, too late, is closed again.
            connecting.then(
                () => link.disconnect(),
                () => {}
            )
            return false
        }
        if (!this.attachIfCurrent(link, signal)) return false
        this.setStatus({ ...statusFromMode('lan'), controllerId })
        this.keepUpdaterLink()
        this.keepBackupKey(controllerId)
        return true
    }

    /**
     * The default Local link transport: the envelope client over
     * `openLocalLink`. Opening the link and the Controller's first answer
     * share the one timeout in `signal`.
     */
    private localLinkTransport(options: {
        controllerId: string
        signal: AbortSignal
    }): ControllerTransport | null {
        const open = this.connectors.openLocalLink
        if (!open) return null
        const { controllerId, signal } = options
        return new EnvelopeClient({
            carrier: new LocalLinkCarrier((closed) =>
                open({
                    controllerId,
                    signal: AbortSignal.any([closed, signal]),
                })
            ),
            controllerId,
            keyStore: this.keyStore,
            controllerProbeTimeoutMs: this.localLinkTimeoutMs(),
        })
    }

    private localLinkTimeoutMs(): number {
        return this.options.localLinkTimeoutMs ?? 3_000
    }

    private localLinkDue(): boolean {
        const retryMs = this.options.localLinkRetryMs ?? 60_000
        return Date.now() - this.localLinkTriedAt >= retryMs
    }

    private async attachRelay(signal: AbortSignal): Promise<RelayAttempt> {
        if (signal.aborted) return 'relayUnreached'
        const controllerId = this.activeControllerId()

        if (this.options.relayAllowed && !this.options.relayAllowed()) {
            return 'relayUnreached'
        }

        if (!controllerId || this.pairingLoss) return 'unpaired'
        const record = await this.keyStore.load(controllerId)
        if (!record) return 'unpaired'

        let relay: ControllerTransport
        try {
            const created = this.connectors.createRelayTransport({
                controllerId,
                accessClientId: record.enrollment.accessClientId,
            })
            if (!created) return 'relayUnreached'
            relay = this.watchAccess(created)
            await relay.connect()
        } catch (error) {
            // A refusal of this client's keys is reported as pairing loss.
            if (pairAgainReason(error)) return 'unpaired'
            return relayUnreached(error) ? 'relayUnreached' : 'controllerSilent'
        }
        if (!this.attachIfCurrent(relay, signal)) return 'relayUnreached'
        this.setStatus({
            ...statusFromMode('relay'),
            controllerId,
        })
        this.keepBackupKey(controllerId)
        return 'attached'
    }

    private async fallbackToRelayOrOffline(): Promise<void> {
        await this.runAttempt(async (signal) => {
            this.teardownTransport()
            this.setStatus(statusFromMode('probing'))
            await this.settleWithoutLocalLink(
                signal,
                await this.attachRelay(signal)
            )
        })
    }

    /**
     * Watches every call on `transport` for the errors that mean this client
     * must pair again at home. The caller still gets the error; the
     * connection clears refused keys and stays offline.
     */
    private watchAccess(transport: ControllerTransport): ControllerTransport {
        const notice = (error: unknown) => this.noticeAccessError(error)
        return new Proxy(transport, {
            get(target, property) {
                const value = Reflect.get(target, property, target)
                if (typeof value !== 'function') return value
                return (...args: unknown[]) => {
                    const result = value.apply(target, args)
                    if (result instanceof Promise) result.catch(notice)
                    return result
                }
            },
        })
    }

    private noticeAccessError(error: unknown): void {
        const reason = pairAgainReason(error)
        const keyStore = this.keyStore
        const controllerId = this.activeControllerId()
        if (!reason || !controllerId) return
        // The Controller refused these keys, so they are worth nothing now.
        if (keysRefused(reason)) {
            this.clearingKeys = keyStore.clear(controllerId).catch(() => {})
        }
        this.setPairingLoss({ controllerId, reason })
        this.attempt?.abort()
        this.teardownTransport()
        this.setStatus(statusFromMode('offline'))
    }

    /**
     * False while this client must still pair again. Pairing again (keys for
     * the Home in the store) clears the loss.
     */
    private async recoveredFromPairingLoss(): Promise<boolean> {
        const loss = this.pairingLoss
        if (!loss) return true
        await this.clearingKeys
        const record = await this.keyStore.load(loss.controllerId)
        if (!record) return false
        this.setPairingLoss(null)
        return true
    }

    private setPairingLoss(loss: PairingLoss | null): void {
        this.pairingLoss = loss
        for (const listener of this.pairingLossListeners) listener(loss)
    }

    /** Attaches `transport` unless `signal` was aborted; then disconnects it. */
    private attachIfCurrent(
        transport: ControllerTransport,
        signal: AbortSignal
    ): boolean {
        if (signal.aborted) {
            transport.disconnect()
            return false
        }
        this.attachTransport(transport)
        return true
    }

    private attachTransport(transport: ControllerTransport): void {
        this.teardownTransport()
        this.setUnreachable(null)
        this.transport = transport
        this.eventUnsub = transport.subscribeEvents((event) => {
            this.capabilitySession.deliver(event, () =>
                this.requestCapabilitySnapshot()
            )
            for (const listener of this.eventListeners) {
                listener(event)
            }
        })
        this.backgroundErrorUnsub =
            transport.onBackgroundError?.((error) => {
                if (this.transport === transport) this.noticeAccessError(error)
            }) ?? null
        this.closedUnsub =
            transport.onClosed?.(() => {
                if (this.transport === transport) {
                    void this.fallbackToRelayOrOffline()
                }
            }) ?? null
        this.capabilitySession.connect(() => this.requestCapabilitySnapshot())
    }

    private requestCapabilitySnapshot(): void | Promise<void> {
        return this.transport?.requestCapabilitySnapshot?.()
    }

    private teardownTransport(): void {
        this.eventUnsub?.()
        this.eventUnsub = null
        this.backgroundErrorUnsub?.()
        this.backgroundErrorUnsub = null
        this.closedUnsub?.()
        this.closedUnsub = null
        this.capabilitySession.disconnect()
        this.transport?.disconnect()
        this.transport = null
    }

    private setUnreachable(unreachable: ControllerUnreachable | null): void {
        if (
            this.unreachable?.homeNetwork === unreachable?.homeNetwork &&
            this.unreachable?.relay === unreachable?.relay
        ) {
            return
        }
        this.unreachable = unreachable
        for (const listener of this.unreachableListeners) listener(unreachable)
    }

    private setStatus(status: ConnectionStatus): void {
        this.status = status
        for (const listener of this.statusListeners) {
            listener(status)
        }
    }

    private startReprobeLoop(): void {
        const interval = this.options.reprobeIntervalMs ?? 10_000
        this.reprobeTimer = setInterval(() => {
            if (this.attempt) return
            if (
                this.status.mode === 'relay' ||
                this.status.mode === 'offline'
            ) {
                void this.runAttempt((signal) => this.upgrade(signal))
            }
        }, interval)
    }

    private async upgrade(signal: AbortSignal): Promise<void> {
        // A client that must pair again stays offline, even at home.
        if (!(await this.recoveredFromPairingLoss())) return
        // Offline, every tick tries a link; on the Relay, every retry period.
        const offline = this.status.mode === 'offline'
        if (offline || this.localLinkDue()) {
            if (await this.attachLocalLink(signal)) return
        }
        if (signal.aborted || this.status.mode !== 'offline') return
        // An offline client must also notice when Relay comes back.
        await this.settleWithoutLocalLink(
            signal,
            await this.attachRelay(signal)
        )
    }
}

/** The browser's default: a WebRTC link set up through Convex. */
function browserLocalLink(
    options: ControllerConnectionOptions
): ControllerConnectors['openLocalLink'] {
    const { convex, localLinkSetupApi, relayAllowed } = options
    if (!convex || !localLinkSetupApi) return undefined
    // `relayAllowed` is the caller's word that Convex auth is ready.
    const setup = convexLocalLinkSetup(
        convex,
        localLinkSetupApi,
        relayAllowed && { ready: relayAllowed }
    )
    return ({ controllerId, signal }) =>
        openWebRtcLink({ controllerId, setup, signal })
}

/** The browser's default: a WebRTC link to the Updater, set up through Core. */
function browserUpdaterLink(): ControllerConnectors['openUpdaterLink'] {
    if (typeof RTCPeerConnection !== 'function') return undefined
    return (options) => openUpdaterLink(options)
}

/** Settles as `work` does, or rejects once `signal` aborts first. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const aborted = () => reject(notConnected('Timed out'))
        if (signal.aborted) return aborted()
        signal.addEventListener('abort', aborted, { once: true })
        work.then(resolve, reject).finally(() =>
            signal.removeEventListener('abort', aborted)
        )
    })
}

/** This device did not reach the Relay at all, so no Controller could answer. */
function relayUnreached(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === RELAY_DISCONNECTED_ERROR_CODE
    )
}

function notConnected(message: string): ApiError {
    return new ApiError(NOT_CONNECTED_ERROR_CODE, message)
}

function controllerAnswered(err: unknown): boolean {
    if (err instanceof SignedRefusal || err instanceof ZodError) return true
    return err instanceof ApiError && err.status !== undefined
}
