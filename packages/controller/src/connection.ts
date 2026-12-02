import {
    type AccessClient,
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    ApiError,
    type ApplyUpdateResponse,
    type AssignRoomRequest,
    CapabilitySession,
    type CapabilityView,
    type CommandResult,
    type CommissionRequest,
    type CommissionResponse,
    type ConnectionStatus,
    type CreateRoomRequest,
    type Device,
    type DeviceCommand,
    type DeviceEvent,
    type HealthTrend,
    type HistoryQuery,
    type HistoryQueryRead,
    type HomeMeterDesignation,
    type HomeMeterDesignationSelection,
    type HouseholdMember,
    type IdentifyResponse,
    type LanSocket,
    type LanUpdateStatus,
    MAINTENANCE_ERROR_CODE,
    type MatterWifiResponse,
    NOT_CONNECTED_ERROR_CODE,
    type PatchDeviceRequest,
    type PatchOutletRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    RELAY_DISCONNECTED_ERROR_CODE,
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
import {
    discoverController,
    identifyController,
    isLocalDevDashboard,
    isLoopbackControllerUrl,
    lanDiscoveryCandidates,
    lanUpdateStatusUrl,
    type ProbeResult,
    probeLanUpdateStatus,
} from './discovery.ts'
import type { LocalSessionAuth } from './http.ts'
import { LocalSession } from './local-session.ts'
import {
    getRememberedBaseUrl,
    getRememberedControllerId,
    setRememberedBaseUrl,
    setRememberedControllerId,
    webUpdateMemoryStore,
} from './storage.ts'
import { EnvelopeClient } from './transports/envelope-client.ts'
import { LanTransport } from './transports/lan.ts'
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

/**
 * How the connection reaches Controllers. Defaults use real HTTP,
 * WebSocket, and Convex Relay; tests pass a fake Controller here
 * (see `@nemu/controller/testing`).
 */
function unsupported(operation: string): ApiError {
    return new ApiError(
        'unsupported_action',
        `${operation} is not supported by this Controller. Update the Controller.`
    )
}

export type ControllerConnectors = {
    discover: (
        candidates: string[] | undefined,
        rememberedBaseUrl: string | null
    ) => Promise<ProbeResult | null>
    identify: (baseUrl: string) => Promise<IdentifyResponse>
    createLanTransport: (options: {
        baseUrl: string
        /** The Local session for this Home's keys; absent without keys. */
        localSession?: LocalSessionAuth
        /** This client's Access Client ID, or null without keys. */
        accessClientId: string | null
    }) => ControllerTransport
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
    /** The Updater's unauthenticated LAN Update status at `url` (6369). */
    probeLanUpdateStatus: (url: string) => Promise<LanUpdateStatus>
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
     * connection authorizes with them only: Local sessions on LAN, sealed
     * envelopes over Relay (ADR-0001). There are no bearer tokens.
     */
    accessClientKeyStore: AccessClientKeyStore
    /** Override discovery candidates (useful in tests / local core). */
    lanCandidates?: string[]
    /** How often to reprobe LAN while on relay. */
    reprobeIntervalMs?: number
    /**
     * The Convex setup mailbox (`setup:postOffer`, `setup:answer`). With
     * `convex`, the browser opens WebRTC Local links through it.
     */
    localLinkSetupApi?: LocalLinkSetupApi
    /** How long a Local link may take to open before the Relay. Default 3 s. */
    localLinkTimeoutMs?: number
    /** How often to retry a Local link while on the Relay. Default 60 s. */
    localLinkRetryMs?: number
    /**
     * The selected Home. When set, the connection only attaches to a LAN
     * Controller that identifies as this Home and only uses this Home's
     * keys. Without it the connection adopts whichever Controller answers
     * (dashboard single-Home behavior).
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
 * Neither LAN nor Relay reached the Controller. Says what this device itself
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
 * Owns transport selection: probe LAN first, fall back to Convex relay,
 * and upgrade back to LAN when the controller becomes reachable again.
 */
export class ControllerConnection {
    private status: ConnectionStatus = statusFromMode('probing')
    private transport: ControllerTransport | null = null
    private readonly statusListeners = new Set<StatusListener>()
    private readonly eventListeners = new Set<(event: DeviceEvent) => void>()
    private eventUnsub: (() => void) | null = null
    private socketUnsub: (() => void) | null = null
    private lanSocket: LanSocket | null = null
    private backgroundErrorUnsub: (() => void) | null = null
    private reprobeTimer: ReturnType<typeof setInterval> | null = null
    private readonly options: ControllerConnectionOptions
    private started = false
    /**
     * The connection attempt in flight. A newer attempt or `stop()` aborts
     * it, and an aborted attempt attaches nothing.
     */
    private attempt: AbortController | null = null
    private readonly capabilitySession = new CapabilitySession()
    /** Last LAN address that answered for each selected Home. */
    private readonly lanAddresses = new Map<string, string>()
    private readonly connectors: ControllerConnectors
    /** Controller adopted from LAN identify when no Home is selected. */
    private identifiedControllerId: string | null = null
    private readonly updates: UpdateFollower
    private pairingLoss: PairingLoss | null = null
    private readonly pairingLossListeners = new Set<PairingLossListener>()
    private unreachable: ControllerUnreachable | null = null
    private readonly unreachableListeners = new Set<UnreachableListener>()
    /** Clearing refused keys, which `connect` waits for. */
    private clearingKeys: Promise<void> | null = null
    private readonly lanBackoff = new LanBackoff()
    /** When a Local link was last tried, in ms; never at first. */
    private localLinkTriedAt = Number.NEGATIVE_INFINITY
    /** The browser's Updater link, kept open while Core is reachable. */
    private updaterLink: UpdaterLink | null = null
    private updaterLinkOpening: AbortController | null = null
    private closedUnsub: (() => void) | null = null

    constructor(options: ControllerConnectionOptions) {
        this.options = options
        this.connectors = {
            discover: (candidates, rememberedBaseUrl) =>
                discoverController(candidates, rememberedBaseUrl),
            identify: (baseUrl) => identifyController(baseUrl),
            createLanTransport: ({ baseUrl, localSession }) =>
                new LanTransport({ baseUrl, localSession }),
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
            probeLanUpdateStatus: (url) => probeLanUpdateStatus(url),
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
        return (
            this.selectedControllerId ??
            this.identifiedControllerId ??
            getRememberedControllerId()
        )
    }

    private get keyStore(): AccessClientKeyStore {
        return this.options.accessClientKeyStore
    }

    private rememberedBaseUrl(): string | null {
        const selected = this.selectedControllerId
        if (!selected) return getRememberedBaseUrl()
        return this.lanAddresses.get(selected) ?? null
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

    /** Set while neither LAN nor Relay reaches the Controller, else null. */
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
     * Access Client approval requests as they are created, decided or expire,
     * from the LAN live events. Core sends them only to eligible approvers.
     * Over Relay nothing is pushed: poll `listAccessClientApprovals`.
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
        const probe = await this.discover()
        if (probe) {
            if (await this.attachLan(probe, signal)) return
        }
        void this.updates.suspect()
        if (probe) {
            // A reachable local core beats relay to a paired prod controller.
            if (
                isLocalDevDashboard() &&
                isLoopbackControllerUrl(probe.baseUrl)
            ) {
                this.goOffline(signal)
                return
            }
        }
        await this.settleWithoutLan(signal, {
            lanAnswered: probe !== null,
            relay: await this.attachRelay(signal),
        })
    }

    private goOffline(signal: AbortSignal): void {
        if (signal.aborted) return
        if (this.status.mode === 'offline' && !this.transport) return
        this.teardownTransport()
        this.setStatus(statusFromMode('offline'))
    }

    /**
     * After LAN did not attach: done if Relay did, otherwise offline, and
     * unreachable when this client could have reached the Controller.
     */
    private async settleWithoutLan(
        signal: AbortSignal,
        seen: { lanAnswered: boolean; relay: RelayAttempt }
    ): Promise<void> {
        if (seen.relay === 'attached') return
        if (seen.relay === 'unpaired') {
            if (!signal.aborted) this.setUnreachable(null)
            return this.goOffline(signal)
        }
        const homeNetwork = seen.lanAnswered
            ? 'reached'
            : await this.homeNetworkReach()
        if (signal.aborted) return
        this.setUnreachable({
            homeNetwork,
            relay: seen.relay === 'controllerSilent',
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
     * Zigbee commissioning works over LAN and Relay for every Membership
     * (ADR-0034). Starting Matter commissioning, and Matter Wi-Fi, need the
     * Home network: pairing codes and Wi-Fi credentials must not cross Relay
     * until its envelopes are encrypted end to end (NEM-63). Like setup,
     * commissioning never queues: it needs a live connection.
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

    /** Device and Room setup works the same over LAN and Relay. */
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
     * The caller's Membership role for this session, over LAN or Relay.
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
        return await transport.getSession()
    }

    async getReleaseStatus(): Promise<UpdateStatusResponse> {
        const transport = this.requireConnectedTransport('Installed Release')
        if (!transport.getReleaseStatus) {
            throw new Error(
                'Installed Release is not supported by this controller'
            )
        }
        const status = await transport.getReleaseStatus()
        if (this.transport === transport) void this.updates.observe(status)
        return status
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
            return await this.probeLanUpdateStatus()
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

    private async probeLanUpdateStatus(): Promise<LanUpdateStatus | null> {
        const remembered = this.rememberedBaseUrl()
        const baseUrls = remembered
            ? [remembered]
            : (this.options.lanCandidates ?? lanDiscoveryCandidates())
        const urls = new Set(baseUrls.map(lanUpdateStatusUrl))
        for (const url of urls) {
            if (!url) continue
            try {
                return await this.connectors.probeLanUpdateStatus(url)
            } catch {}
        }
        return null
    }

    /** The Controller's own health, the same for every Membership, over LAN and Relay. */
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

    /** A Service log snapshot, for Owners only, over LAN or Relay. */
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
     * A live Service log tail, for Owners on the Home network only
     * (ADR-0042). When LAN is lost the tail ends with `lanLost`; it never
     * moves to Relay, where only a snapshot is offered.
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
     * LAN falls back to Relay, and either ends unreachable when the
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
     * over LAN or Relay: its own Membership's, or every Membership's for an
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
     * Approves or denies a new Access Client, over LAN or Relay. Returns the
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

    /** Setup never queues: it needs a live LAN or Relay connection now. */
    private requireSetupTransport(): ControllerTransport {
        return this.requireConnectedTransport('Device and Room setup')
    }

    /** Refuses over Relay before anything is built or sent. */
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

    private discover(): Promise<ProbeResult | null> {
        return this.connectors.discover(
            this.options.lanCandidates,
            this.rememberedBaseUrl()
        )
    }

    private async attachLan(
        probe: ProbeResult,
        signal: AbortSignal
    ): Promise<boolean> {
        try {
            const selected = this.selectedControllerId
            // Keys go only to a Controller that said which Home it is.
            const identity = await this.connectors
                .identify(probe.baseUrl)
                .catch(() => null)
            if (!identity?.registered || signal.aborted) return false
            const { controllerId } = identity
            // Never send the selected Home's credential to another Home.
            if (selected && controllerId !== selected) return false
            if (!selected) {
                this.identifiedControllerId = controllerId
                setRememberedControllerId(controllerId)
            }
            // Without keys, LAN still answers health and setup; the
            // authenticated APIs fail on the first real call.
            const keyStore = this.keyStore
            const record = await keyStore.load(controllerId)
            const lan = this.watchAccess(
                this.connectors.createLanTransport({
                    baseUrl: probe.baseUrl,
                    accessClientId: record?.enrollment.accessClientId ?? null,
                    localSession: record
                        ? new LocalSession({
                              baseUrl: probe.baseUrl,
                              controllerId,
                              keyStore,
                          })
                        : undefined,
                })
            )

            // WS may fail if /ws isn't implemented yet — still allow REST-only LAN.
            await lan.connect().catch(() => {})

            // With keys, check Devices before LAN replaces the current
            // transport. On localhost those keys are often the prod house's —
            // keep LAN so setup can re-pair instead of jumping to nemu.local
            // over relay.
            if (record !== null && !isLoopbackControllerUrl(probe.baseUrl)) {
                try {
                    await lan.getDevices()
                } catch {
                    lan.disconnect()
                    return false
                }
            }

            if (!this.attachIfCurrent(lan, signal)) return false
            this.rememberLanAddress(controllerId, probe.baseUrl)
            this.setStatus({
                ...statusFromMode('lan'),
                baseUrl: probe.baseUrl,
                controllerId,
                ...(this.lanSocket && { lanSocket: this.lanSocket }),
            })
            return true
        } catch {
            return false
        }
    }

    /**
     * Tries a Local link to the active Controller with this client's keys,
     * and attaches it once the Controller answers on it within
     * `localLinkTimeoutMs`.
     */
    private async attachLocalLink(signal: AbortSignal): Promise<boolean> {
        const open = this.connectors.openLocalLink
        const controllerId = this.activeControllerId()
        if (!open || !controllerId || this.pairingLoss) return false
        const keyStore = this.keyStore
        if (!(await keyStore.load(controllerId))) return false
        this.localLinkTriedAt = Date.now()
        const timeoutMs = this.options.localLinkTimeoutMs ?? 3_000
        const opening = AbortSignal.any([
            signal,
            AbortSignal.timeout(timeoutMs),
        ])
        const link = this.watchAccess(
            new EnvelopeClient({
                carrier: new LocalLinkCarrier((closed) =>
                    open({
                        controllerId,
                        signal: AbortSignal.any([closed, opening]),
                    })
                ),
                controllerId,
                keyStore,
                controllerProbeTimeoutMs: timeoutMs,
            })
        )
        try {
            await abortable(link.connect(), opening)
        } catch {
            link.disconnect()
            return false
        }
        if (!this.attachIfCurrent(link, signal)) return false
        this.setStatus({ ...statusFromMode('lan'), controllerId })
        this.keepUpdaterLink()
        return true
    }

    private localLinkDue(): boolean {
        const retryMs = this.options.localLinkRetryMs ?? 60_000
        return Date.now() - this.localLinkTriedAt >= retryMs
    }

    private rememberLanAddress(controllerId: string, baseUrl: string): void {
        if (!this.selectedControllerId) {
            setRememberedBaseUrl(baseUrl)
            return
        }
        this.lanAddresses.set(controllerId, baseUrl)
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
        return 'attached'
    }

    private async fallbackToRelayOrOffline(): Promise<void> {
        await this.runAttempt(async (signal) => {
            this.teardownTransport()
            this.setStatus(statusFromMode('probing'))
            await this.settleWithoutLan(signal, {
                lanAnswered: false,
                relay: await this.attachRelay(signal),
            })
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
        this.lanBackoff.reset()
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
        this.socketUnsub =
            transport.subscribeSocket?.((socket) => {
                const reopened = this.lanSocket === 'dropped'
                this.lanSocket = socket
                if (this.status.mode === 'lan') {
                    this.setStatus({ ...this.status, lanSocket: socket })
                }
                if (reopened && socket === 'open') {
                    this.capabilitySession.connect(() =>
                        this.requestCapabilitySnapshot()
                    )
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
        this.socketUnsub?.()
        this.socketUnsub = null
        this.lanSocket = null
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
        // A client that must pair again stays offline, even on the LAN.
        if (!(await this.recoveredFromPairingLoss())) return
        if (this.localLinkDue() && (await this.attachLocalLink(signal))) return
        if (signal.aborted) return
        // Holding Relay, back off a LAN that keeps refusing this client.
        const onRelay = this.status.mode === 'relay'
        if (onRelay && this.lanBackoff.skipTick()) return
        const probe = await this.discover()
        const ok = probe !== null && (await this.attachLan(probe, signal))
        if (signal.aborted) return
        if (onRelay && probe !== null && !ok) this.lanBackoff.refused()
        // LAN is the only path this loop upgrades to, but an offline client
        // must also notice when Relay comes back.
        if (!ok && this.status.mode === 'offline') {
            await this.settleWithoutLan(signal, {
                lanAnswered: probe !== null,
                relay: await this.attachRelay(signal),
            })
        }
    }
}

/** The browser's default: a WebRTC link set up through Convex. */
function browserLocalLink(
    options: ControllerConnectionOptions
): ControllerConnectors['openLocalLink'] {
    const { convex, localLinkSetupApi } = options
    if (!convex || !localLinkSetupApi) return undefined
    const setup = convexLocalLinkSetup(convex, localLinkSetupApi)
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

const MAX_SKIPPED_TICKS = 31

/** Skips twice as many re-probe ticks after each LAN refusal in a row. */
class LanBackoff {
    private refusals = 0
    private skip = 0

    /** True, spending one skipped tick, while backing off. */
    skipTick(): boolean {
        if (this.skip === 0) return false
        this.skip--
        return true
    }

    refused(): void {
        this.refusals++
        this.skip = Math.min(2 ** this.refusals - 1, MAX_SKIPPED_TICKS)
    }

    reset(): void {
        this.refusals = 0
        this.skip = 0
    }
}

function controllerAnswered(err: unknown): boolean {
    if (err instanceof SignedRefusal || err instanceof ZodError) return true
    return err instanceof ApiError && err.status !== undefined
}
