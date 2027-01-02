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
    type ControllerNetwork,
    type ControllerWifiNetwork,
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
    type JoinControllerWifiRequest,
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
    RELAY_PLAN_REQUIRED_ERROR_CODE,
    type ReleaseChannel,
    type RenameDeviceRequest,
    type RenameRoomRequest,
    type RestartServiceResponse,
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
    type UpdateStatusResponse,
    type UpdateWindow,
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
import type { FollowedUpdate, LastSeenUpdate } from './followed-update.ts'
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
import { UpdateFollower, type UpdateMemoryStore } from './update-follower.ts'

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

const CONTROLLER_NETWORK = 'The Controller network'
const CONTROLLER_WIFI = 'Changing Controller Wi-Fi'

function unsupported(operation: string): ApiError {
    return new ApiError(
        'unsupported_action',
        `${operation} is not supported by this Controller. Update the Controller.`
    )
}

export type ControllerConnectors = {
    createLocalLinkTransport: (options: {
        controllerId: string
        accessClientId: string
        signal: AbortSignal
    }) => ControllerTransport | null
    createRelayTransport: (options: {
        controllerId: string
        accessClientId: string
    }) => ControllerTransport | null
    onHomeNetwork?: () => Promise<HomeNetworkReach>
    readUpdaterStatus?: (options: {
        controllerId: string
    }) => Promise<LanUpdateStatus>
    openLocalLink?: (options: {
        controllerId: string
        signal: AbortSignal
    }) => Promise<LocalLink>
    openUpdaterLink?: (options: {
        controllerId: string
        exchange: (offer: string) => Promise<unknown>
        signal: AbortSignal
    }) => Promise<UpdaterLink>
}

export type PairingLoss = {
    controllerId: string
    reason: PairAgainReason
}

export type ControllerConnectionOptions = {
    convex?: ConvexReactClient
    relayApi?: RelayApi
    accessClientKeyStore: AccessClientKeyStore
    backupKeyStore?: BackupKeyStore
    reprobeIntervalMs?: number
    localLinkSetupApi?: LocalLinkSetupApi
    localLinkTimeoutMs?: number
    localLinkDeadline?: (timeoutMs: number) => AbortSignal
    localLinkRetryMs?: number
    relayPlanRecheckMs?: number
    controllerId?: string | null
    relayAllowed?: () => boolean
    updateMemoryStore?: UpdateMemoryStore
    connectors?: Partial<ControllerConnectors>
}

export type ControllerUnreachable = {
    homeNetwork: HomeNetworkReach
    relay: boolean
}

export type HomeNetworkReach = 'reached' | 'unreached' | 'unknown'

export function isUnreachable({
    mode,
}: Pick<ConnectionStatus, 'mode'>): boolean {
    return mode === 'offline' || mode === 'planRequired'
}

type StatusListener = (status: ConnectionStatus) => void
type PairingLossListener = (loss: PairingLoss | null) => void
type UnreachableListener = (unreachable: ControllerUnreachable | null) => void

type RelayAttempt =
    | 'attached'
    | 'controllerSilent'
    | 'relayUnreached'
    | 'planRequired'
    | 'unpaired'

export class ControllerConnection {
    private status: ConnectionStatus = { mode: 'probing' }
    private transport: ControllerTransport | null = null
    private readonly statusListeners = new Set<StatusListener>()
    private readonly eventListeners = new Set<(event: DeviceEvent) => void>()
    private eventUnsub: (() => void) | null = null
    private backgroundErrorUnsub: (() => void) | null = null
    private reprobeTimer: ReturnType<typeof setInterval> | null = null
    private seenRole: SessionResponse['role'] | null = null
    private readonly options: ControllerConnectionOptions
    private started = false
    private attempt: AbortController | null = null
    private readonly capabilitySession = new CapabilitySession()
    private readonly connectors: ControllerConnectors
    private readonly updates: UpdateFollower
    private pairingLoss: PairingLoss | null = null
    private readonly pairingLossListeners = new Set<PairingLossListener>()
    private unreachable: ControllerUnreachable | null = null
    private readonly unreachableListeners = new Set<UnreachableListener>()
    private clearingKeys: Promise<void> | null = null
    private localLinkTriedAt = Number.NEGATIVE_INFINITY
    private relayRefusal: { controllerId: string; at: number } | null = null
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
        this.setStatus({ mode: 'offline' })
    }

    async reprobe({
        recheckPlan = false,
    }: {
        recheckPlan?: boolean
    } = {}): Promise<void> {
        if (recheckPlan) this.relayRefusal = null
        await this.runAttempt((signal) => {
            this.setStatus({ mode: 'probing' })
            return this.connect(signal)
        })
    }

    async authReady(): Promise<void> {
        if (this.status.mode === 'lan' || this.status.mode === 'relay') return
        await this.reprobe()
    }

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

    private goOffline(
        signal: AbortSignal,
        mode: 'offline' | 'planRequired' = 'offline'
    ): void {
        if (signal.aborted) return
        if (this.status.mode === mode && !this.transport) return
        this.teardownTransport()
        this.setStatus({ mode })
    }

    private async settleWithoutLocalLink(
        signal: AbortSignal,
        relay: RelayAttempt
    ): Promise<void> {
        if (relay === 'attached') return
        if (relay === 'unpaired') {
            if (!signal.aborted) this.setUnreachable(null)
            return this.goOffline(signal)
        }
        if (relay === 'planRequired') {
            if (!signal.aborted) this.setUnreachable(null)
            return this.goOffline(signal, 'planRequired')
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
        const { transport } = this
        if (!transport) throw notConnected('Not connected to the Home')
        try {
            return await transport.getDevices()
        } catch (err) {
            if (this.transport === transport && this.status.mode === 'lan') {
                await this.fallbackToRelayOrOffline()
            }
            throw err
        }
    }

    async sendCommand(cmd: DeviceCommand): Promise<CommandResult> {
        const { transport } = this
        if (!transport) throw notConnected('Not connected to the Home')
        try {
            const result = await transport.sendCommand(cmd)
            if (result.error?.code === MAINTENANCE_ERROR_CODE) {
                this.updates.checkForUpdate()
            }
            return result
        } catch (err) {
            if (err instanceof ApiError && err.status !== undefined) {
                if (err.code === MAINTENANCE_ERROR_CODE) {
                    this.updates.checkForUpdate()
                }
                throw err
            }
            await this.leave(transport)
            throw err
        }
    }

    async permitJoin(seconds: number): Promise<PermitJoinResponse> {
        const transport = this.requireConnectedTransport('Adding Devices')
        if (!transport.permitJoin) {
            throw new Error(
                'Adding Devices is not supported by this Controller'
            )
        }
        return await transport.permitJoin(seconds)
    }

    async commissionMatter(
        request: CommissionRequest
    ): Promise<CommissionResponse> {
        const transport = this.requireConnectedTransport(
            'Adding Matter Devices'
        )
        if (!transport.commissionMatter) {
            throw new Error(
                'Adding Matter Devices is not supported by this Controller'
            )
        }
        return await transport.commissionMatter(request)
    }

    async cancelMatterCommission(): Promise<CommissionResponse> {
        const transport = this.requireConnectedTransport(
            'Adding Matter Devices'
        )
        if (!transport.cancelMatterCommission) {
            throw new Error(
                'Adding Matter Devices is not supported by this Controller'
            )
        }
        return await transport.cancelMatterCommission()
    }

    async getMatterWifi(): Promise<MatterWifiResponse> {
        const transport = this.requireConnectedTransport(
            'Adding Matter Devices'
        )
        if (!transport.getMatterWifi) {
            throw new Error(
                'Adding Matter Devices is not supported by this Controller'
            )
        }
        return await transport.getMatterWifi()
    }

    async saveMatterWifi(
        request: SaveMatterWifiRequest
    ): Promise<MatterWifiResponse> {
        const transport = this.requireConnectedTransport(
            'Adding Matter Devices'
        )
        if (!transport.saveMatterWifi) {
            throw new Error(
                'Adding Matter Devices is not supported by this Controller'
            )
        }
        return await transport.saveMatterWifi(request)
    }

    async getRooms(): Promise<Room[]> {
        const transport = this.requireConnectedTransport('Room loading')
        if (!transport.getRooms) {
            throw new Error('Rooms are not supported by this Controller')
        }
        return await transport.getRooms()
    }

    async renameDevice(request: RenameDeviceRequest): Promise<Device> {
        const transport = this.requireSetupTransport()
        if (!transport.renameDevice) throw unsupported('Renaming Devices')
        return await transport.renameDevice(request)
    }

    async assignRoom(request: AssignRoomRequest): Promise<Device> {
        const transport = this.requireSetupTransport()
        if (!transport.assignRoom) throw unsupported('Assigning Rooms')
        return await transport.assignRoom(request)
    }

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
        const transport = this.requireSetupTransport()
        if (!transport.patchOutlet) throw unsupported('Renaming outlets')
        await transport.patchOutlet(deviceId, outletId, patch)
    }

    async forgetDevice(deviceId: string): Promise<void> {
        await this.removeDevice(deviceId)
    }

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

    async getSession(): Promise<SessionResponse> {
        const transport = this.requireConnectedTransport('Membership role')
        if (!transport.getSession) {
            throw new Error(
                'Membership role is not supported by this Controller'
            )
        }
        const session = await transport.getSession()
        this.noticeRole(session.role)
        return session
    }

    private noticeRole(role: SessionResponse['role']): void {
        const before = this.seenRole
        this.seenRole = role
        const controllerId = this.activeControllerId()
        if (before !== null && before !== role && controllerId) {
            this.keepBackupKey(controllerId)
        }
    }

    async getReleaseStatus(options?: {
        onLocalStatus?: (local: LocalReleaseStatus) => void
    }): Promise<UpdateStatusResponse> {
        const transport = this.requireConnectedTransport('Installed Release')
        if (!transport.getReleaseStatus) {
            throw new Error(
                'Installed Release is not supported by this Controller'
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
        const { transport } = this
        try {
            return await this.getReleaseStatus()
        } catch (error) {
            if (controllerAnswered(error)) throw error
            await this.leave(transport)
            throw error
        }
    }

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

    async getSystemStatus(): Promise<SystemStatus> {
        const transport = this.requireConnectedTransport('System status')
        const read = transport.getSystemStatus?.bind(transport)
        if (!read) {
            throw new Error('System status is not supported by this Controller')
        }
        return await this.readingHealth(read)
    }

    async getHealthTrend(since?: string): Promise<HealthTrend> {
        const transport = this.requireConnectedTransport('Health trend')
        const read = transport.getHealthTrend?.bind(transport)
        if (!read) {
            throw new Error('Health trend is not supported by this Controller')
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

    async getServiceLog(
        request: ServiceLogRequest
    ): Promise<ServiceLogSnapshot> {
        const transport = this.requireConnectedTransport('Service log')
        const read = transport.getServiceLog?.bind(transport)
        if (!read) {
            throw new Error('Service logs are not supported by this Controller')
        }
        return await this.readingHealth(() => read(request))
    }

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

    private async readingHealth<T>(read: () => Promise<T>): Promise<T> {
        const { transport } = this
        try {
            return await read()
        } catch (err) {
            if (controllerAnswered(err)) throw err
            if (transport && this.transport === transport) {
                await this.fallbackToRelayOrOffline()
            }
            throw err
        }
    }

    async restartService(service: string): Promise<RestartServiceResponse> {
        const transport = this.requireConnectedTransport('Restart service')
        if (!transport.restartService) {
            throw new Error(
                'Service restarts are not supported by this Controller'
            )
        }
        return await transport.restartService(service)
    }

    async installRelease(
        platformVersion?: string
    ): Promise<ApplyUpdateResponse> {
        const transport = this.requireConnectedTransport('Install Release')
        if (!transport.installRelease) {
            throw new Error('Install is not supported by this Controller')
        }
        return this.expectingUpdate(
            'install',
            await transport.installRelease(platformVersion)
        )
    }

    async rollbackRelease(): Promise<ApplyUpdateResponse> {
        const transport = this.requireConnectedTransport('Roll back Release')
        if (!transport.rollbackRelease) {
            throw new Error('Rollback is not supported by this Controller')
        }
        return this.expectingUpdate(
            'rollback',
            await transport.rollbackRelease()
        )
    }

    async installOsRelease(): Promise<ApplyUpdateResponse> {
        const transport = this.requireConnectedTransport('Install OS release')
        if (!transport.installOsRelease) {
            throw new Error(
                'Installing an OS release is not supported by this Controller'
            )
        }
        return this.expectingUpdate(
            'osUpdate',
            await transport.installOsRelease()
        )
    }

    private expectingUpdate(
        kind: LastSeenUpdate['kind'],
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
                'Release channel is not supported by this Controller'
            )
        }
        return await transport.switchReleaseChannel(channel)
    }

    async getMembers(): Promise<HouseholdMember[]> {
        const transport = this.requireConnectedTransport('The list of people')
        if (!transport.getMembers) {
            throw new Error(
                'The list of people is not supported by this Controller'
            )
        }
        return await transport.getMembers()
    }

    async inviteMember(email: string): Promise<HouseholdMember> {
        const transport = this.requireConnectedTransport('Inviting people')
        if (!transport.inviteMember) {
            throw new Error(
                'Inviting people is not supported by this Controller'
            )
        }
        return await transport.inviteMember(email)
    }

    async setMemberRole(
        memberId: string,
        role: MembershipRole
    ): Promise<HouseholdMember> {
        const transport = this.requireConnectedTransport('Changing roles')
        if (!transport.setMemberRole) throw unsupported('Changing roles')
        return await transport.setMemberRole(memberId, role)
    }

    async getBackupKey(): Promise<BackupKeyReply> {
        const transport = this.requireConnectedTransport('The Backup key')
        if (!transport.getBackupKey) throw unsupported('The Backup key')
        return await transport.getBackupKey()
    }

    async listBackups(): Promise<BackupList> {
        const transport = this.requireConnectedTransport('Backups')
        if (!transport.listBackups) throw unsupported('Backups')
        return await transport.listBackups()
    }

    async deleteLocalBackup(backupId: string): Promise<void> {
        const transport = this.requireConnectedTransport('Backups')
        if (!transport.deleteLocalBackup) throw unsupported('Backups')
        await transport.deleteLocalBackup(backupId)
    }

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

    async getRestoreOutcome(): Promise<RestoreOutcome | null> {
        const transport = this.requireConnectedTransport('Restoring a Home')
        if (!transport.getRestoreOutcome) throw unsupported('Restoring a Home')
        return await transport.getRestoreOutcome()
    }

    async getCloudBackupStatus(): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.getCloudBackupStatus) throw unsupported('Cloud backup')
        return await transport.getCloudBackupStatus()
    }

    async setCloudBackup(on: boolean): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.setCloudBackup) throw unsupported('Cloud backup')
        return await transport.setCloudBackup(on)
    }

    async setCloudBackupTime(time: string): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.setCloudBackupTime) throw unsupported('Cloud backup')
        return await transport.setCloudBackupTime(time)
    }

    async backUpNow(): Promise<CloudBackupStatus> {
        const transport = this.requireConnectedTransport('Cloud backup')
        if (!transport.backUpNow) throw unsupported('Cloud backup')
        return await transport.backUpNow()
    }

    async restoreCloudBackup(
        request: RestoreCloudBackupRequest
    ): Promise<CloudRestoreProgress | null> {
        const transport = this.requireHomeNetworkTransport('Restoring a Home')
        if (!transport.restoreCloudBackup) throw unsupported('Restoring a Home')
        return await transport.restoreCloudBackup(request)
    }

    async getUpdateWindow(): Promise<UpdateWindow> {
        const transport = this.requireConnectedTransport('The Update window')
        if (!transport.getUpdateWindow) throw unsupported('The Update window')
        return await transport.getUpdateWindow()
    }

    async setUpdateWindow(window: UpdateWindow): Promise<UpdateWindow> {
        const transport = this.requireConnectedTransport('The Update window')
        if (!transport.setUpdateWindow) throw unsupported('The Update window')
        return await transport.setUpdateWindow(window)
    }

    async getControllerNetwork(): Promise<ControllerNetwork> {
        const transport = this.requireConnectedTransport(CONTROLLER_NETWORK)
        if (!transport.getControllerNetwork) {
            throw unsupported(CONTROLLER_NETWORK)
        }
        return await transport.getControllerNetwork()
    }

    async listControllerWifiNetworks(): Promise<ControllerWifiNetwork[]> {
        const transport = this.requireHomeNetworkTransport(CONTROLLER_WIFI)
        if (!transport.listControllerWifiNetworks) {
            throw unsupported(CONTROLLER_WIFI)
        }
        return await transport.listControllerWifiNetworks()
    }

    async joinControllerWifi(
        request: JoinControllerWifiRequest
    ): Promise<ControllerNetwork> {
        const transport = this.requireHomeNetworkTransport(CONTROLLER_WIFI)
        if (!transport.joinControllerWifi) throw unsupported(CONTROLLER_WIFI)
        return await transport.joinControllerWifi(request)
    }

    async confirmControllerWifi(changeId: string): Promise<ControllerNetwork> {
        const transport = this.requireHomeNetworkTransport(CONTROLLER_WIFI)
        if (!transport.confirmControllerWifi) throw unsupported(CONTROLLER_WIFI)
        return await transport.confirmControllerWifi(changeId)
    }

    async forgetControllerWifi(): Promise<ControllerNetwork> {
        const transport = this.requireHomeNetworkTransport(CONTROLLER_WIFI)
        if (!transport.forgetControllerWifi) throw unsupported(CONTROLLER_WIFI)
        return await transport.forgetControllerWifi()
    }

    async getCloudRestoreProgress(): Promise<CloudRestoreProgress | null> {
        const transport = this.requireConnectedTransport('Restoring a Home')
        if (!transport.getCloudRestoreProgress) {
            throw unsupported('Restoring a Home')
        }
        return await transport.getCloudRestoreProgress()
    }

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
                'Removing people is not supported by this Controller'
            )
        }
        await transport.removeMember(memberId)
    }

    async listAccessClients(): Promise<AccessClient[]> {
        const transport = this.requireConnectedTransport(
            'The list of phones and browsers'
        )
        if (!transport.listAccessClients) {
            throw new Error(
                'The list of phones and browsers is not supported by this Controller'
            )
        }
        return await transport.listAccessClients()
    }

    async revokeAccessClient(accessClientId: string): Promise<void> {
        const transport = this.requireConnectedTransport(
            'Revoking phones and browsers'
        )
        if (!transport.revokeAccessClient) {
            throw new Error(
                'Revoking phones and browsers is not supported by this Controller'
            )
        }
        await transport.revokeAccessClient(accessClientId)
    }

    async listAccessClientApprovals(): Promise<AccessClientApproval[]> {
        const transport = this.requireConnectedTransport('Approval requests')
        if (!transport.listAccessClientApprovals) {
            throw new Error(
                'Approval requests are not supported by this Controller'
            )
        }
        return await transport.listAccessClientApprovals()
    }

    async decideAccessClientApproval(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval> {
        const transport = this.requireConnectedTransport(
            'Approving phones and browsers'
        )
        if (!transport.decideAccessClientApproval) {
            throw new Error(
                'Approving phones and browsers is not supported by this Controller'
            )
        }
        return await transport.decideAccessClientApproval(approvalId, decision)
    }

    async approveChannelHandoff(
        offer: ChannelHandoffOffer
    ): Promise<ChannelHandoffGrant> {
        const transport = this.requireConnectedTransport('Channel handoff')
        if (!transport.approveChannelHandoff) {
            throw new Error(
                'Channel handoff is not supported by this Controller'
            )
        }
        const controllerId = this.activeControllerId()
        const record = controllerId
            ? await this.keyStore.load(controllerId)
            : null
        if (!record) {
            throw notConnected(
                'Channel handoff needs a paired phone or browser'
            )
        }
        const paired = await transport.approveChannelHandoff(offer)
        return channelHandoffGrant(paired, record.enrollment)
    }

    async revokeCurrentAccessClient(): Promise<void> {
        const transport = this.requireConnectedTransport(
            'Removing this phone or browser'
        )
        if (!transport.revokeCurrentAccessClient) {
            throw new Error(
                'Removing this phone or browser is not supported by this Controller'
            )
        }
        await transport.revokeCurrentAccessClient()
    }

    async leaveHome(): Promise<void> {
        const transport = this.requireConnectedTransport('Leaving the Home')
        if (!transport.leaveHome) {
            throw new Error(
                'Leaving the Home is not supported by this Controller'
            )
        }
        await transport.leaveHome()
    }

    async listAutomations(): Promise<AutomationSummary[]> {
        return await this.automationRequest('listAutomations')()
    }

    async listDeviceStateFields(): Promise<DeviceStateFields[]> {
        return await this.automationRequest('listDeviceStateFields')()
    }

    async getAutomation(automationId: string): Promise<Automation> {
        return await this.automationRequest('getAutomation')(automationId)
    }

    async createAutomation(automation: AutomationInput): Promise<Automation> {
        return await this.automationRequest('createAutomation')(automation)
    }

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

    async runAutomationNow(automationId: string): Promise<AutomationRun> {
        return await this.automationRequest('runAutomationNow')(automationId)
    }

    async listAutomationRuns(
        automationId: string,
        page?: { cursor?: string; limit?: number }
    ): Promise<AutomationRunsPage> {
        return await this.automationRequest('listAutomationRuns')(
            automationId,
            page
        )
    }

    async getAutomationAttention(): Promise<AutomationAttention> {
        return await this.automationRequest('getAutomationAttention')()
    }

    async getHomeTimezone(): Promise<HomeTimezone> {
        return await this.automationRequest('getHomeTimezone')()
    }

    async setHomeTimezone(timezone: string): Promise<HomeTimezone> {
        return await this.automationRequest('setHomeTimezone')(timezone)
    }

    async getHomeLocation(): Promise<HomeLocation | null> {
        return await this.automationRequest('getHomeLocation')()
    }

    async setHomeLocation(location: HomeLocation): Promise<HomeLocation> {
        return await this.automationRequest('setHomeLocation')(location)
    }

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
            throw notConnected(
                `${operation} needs a connection to the Controller`
            )
        }
        return this.transport
    }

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
            connecting.then(
                () => link.disconnect(),
                () => {}
            )
            return false
        }
        if (!this.attachIfCurrent(link, signal)) return false
        this.setStatus({ mode: 'lan', controllerId })
        this.keepUpdaterLink()
        this.keepBackupKey(controllerId)
        return true
    }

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

    private relayRefusedLately(controllerId: string): boolean {
        const recheckMs = this.options.relayPlanRecheckMs ?? 5 * 60_000
        return (
            this.relayRefusal?.controllerId === controllerId &&
            Date.now() - this.relayRefusal.at < recheckMs
        )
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
        if (this.relayRefusedLately(controllerId)) return 'planRequired'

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
            if (pairAgainReason(error)) return 'unpaired'
            if (relayNeedsPlan(error)) return 'planRequired'
            return relayUnreached(error) ? 'relayUnreached' : 'controllerSilent'
        }
        if (!this.attachIfCurrent(relay, signal)) return 'relayUnreached'
        this.setStatus({
            mode: 'relay',
            controllerId,
        })
        this.keepBackupKey(controllerId)
        return 'attached'
    }

    private async leave(failed: ControllerTransport | null): Promise<void> {
        if (!failed || this.transport !== failed) return
        if (this.status.mode === 'lan') {
            await this.fallbackToRelayOrOffline()
        } else if (this.status.mode === 'relay') {
            this.teardownTransport()
            this.setStatus({ mode: 'offline' })
        }
    }

    private async fallbackToRelayOrOffline(): Promise<void> {
        await this.runAttempt(async (signal) => {
            this.teardownTransport()
            this.setStatus({ mode: 'probing' })
            await this.settleWithoutLocalLink(
                signal,
                await this.attachRelay(signal)
            )
        })
    }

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
        if (relayNeedsPlan(error)) {
            this.noticeRelayRefusal()
            return
        }
        const reason = pairAgainReason(error)
        const keyStore = this.keyStore
        const controllerId = this.activeControllerId()
        if (!reason || !controllerId) return
        if (keysRefused(reason)) {
            this.clearingKeys = keyStore.clear(controllerId).catch(() => {})
        }
        this.setPairingLoss({ controllerId, reason })
        this.attempt?.abort()
        this.teardownTransport()
        this.setStatus({ mode: 'offline' })
    }

    private noticeRelayRefusal(): void {
        const controllerId = this.activeControllerId()
        if (!controllerId) return
        this.relayRefusal = { controllerId, at: Date.now() }
        if (this.status.mode !== 'relay') return
        this.teardownTransport()
        this.setStatus({ mode: 'planRequired' })
    }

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
                this.status.mode === 'offline' ||
                this.status.mode === 'planRequired'
            ) {
                void this.runAttempt((signal) => this.upgrade(signal))
            }
        }, interval)
    }

    private async upgrade(signal: AbortSignal): Promise<void> {
        if (!(await this.recoveredFromPairingLoss())) return
        const disconnected = this.status.mode !== 'relay'
        if (disconnected || this.localLinkDue()) {
            if (await this.attachLocalLink(signal)) return
        }
        if (signal.aborted || this.status.mode === 'relay') return
        await this.settleWithoutLocalLink(
            signal,
            await this.attachRelay(signal)
        )
    }
}

function browserLocalLink(
    options: ControllerConnectionOptions
): ControllerConnectors['openLocalLink'] {
    const { convex, localLinkSetupApi, relayAllowed } = options
    if (!convex || !localLinkSetupApi) return undefined
    const setup = convexLocalLinkSetup(
        convex,
        localLinkSetupApi,
        relayAllowed && { ready: relayAllowed }
    )
    return ({ controllerId, signal }) =>
        openWebRtcLink({ controllerId, setup, signal })
}

function browserUpdaterLink(): ControllerConnectors['openUpdaterLink'] {
    if (typeof RTCPeerConnection !== 'function') return undefined
    return (options) => openUpdaterLink(options)
}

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

function relayUnreached(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === RELAY_DISCONNECTED_ERROR_CODE
    )
}

function relayNeedsPlan(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === RELAY_PLAN_REQUIRED_ERROR_CODE
    )
}

function notConnected(message: string): ApiError {
    return new ApiError(NOT_CONNECTED_ERROR_CODE, message)
}

function controllerAnswered(err: unknown): boolean {
    if (err instanceof SignedRefusal || err instanceof ZodError) return true
    return err instanceof ApiError && err.status !== undefined
}
