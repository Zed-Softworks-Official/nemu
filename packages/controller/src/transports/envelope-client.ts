import {
    type AccessClient,
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    ApiError,
    type ApplyUpdateResponse,
    type ApprovedChannelHandoff,
    type AssignRoomRequest,
    AUTOMATION_READ_REQUESTS,
    type Automation,
    type AutomationAttention,
    type AutomationInput,
    type AutomationRun,
    type AutomationRunsPage,
    type AutomationSummary,
    accessClientApprovalSchema,
    accessClientSchema,
    applyUpdateResponseSchema,
    approvedChannelHandoffSchema,
    assignRoomRequestSchema,
    type BackupKeyReply,
    type BackupList,
    type BeginRestoreRequest,
    type ChannelHandoffRequest,
    type CloudBackupStatus,
    type CloudRestoreProgress,
    type CommandResult,
    type CommissionRequest,
    type CommissionResponse,
    type ControllerNetwork,
    type ControllerReply,
    type ControllerRequest,
    type ControllerWifiNetwork,
    type CreateRoomRequest,
    capabilityWatchPushSchema,
    commissionRequestSchema,
    controllerReplySchema,
    controllerRequestSchema,
    createRoomRequestSchema,
    type Device,
    type DeviceCommand,
    type DeviceEvent,
    type DeviceStateFields,
    type HealthTrendPage,
    type HistoryQuery,
    type HistoryQueryRead,
    type HomeLocation,
    type HomeMeterDesignation,
    type HomeMeterDesignationSelection,
    type HomeTimezone,
    type HouseholdMember,
    healthTrendPageSchema,
    historyQueryReadSchema,
    homeMeterDesignationResultSchema,
    householdMemberSchema,
    type JoinControllerWifiRequest,
    LOCAL_LINK_ONLY_REQUESTS,
    type LocalBackupPiece,
    type LocalReleaseStatus,
    localReleaseStatusSchema,
    type MatterWifiResponse,
    type MembershipRole,
    type PatchDeviceRequest,
    type PatchOutletRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    pairAgainReasonSchema,
    parseDeviceList,
    patchOutletRequestSchema,
    patchRoomRequestSchema,
    permitJoinRequestSchema,
    permitJoinResponseSchema,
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
    renameDeviceRequestSchema,
    renameRoomRequestSchema,
    restartServiceResponseSchema,
    roundCoordinate,
    type SaveMatterWifiRequest,
    type ServiceLogRequest,
    type ServiceLogSnapshot,
    type ServiceLogTailEndReason,
    type SessionResponse,
    type SwitchReleaseChannelResponse,
    type SystemStatus,
    saveMatterWifiRequestSchema,
    serviceLogSnapshotSchema,
    serviceLogTailPushSchemas,
    sessionResponseSchema,
    switchReleaseChannelResponseSchema,
    systemStatusSchema,
    type UpdateStatusResponse,
    type UpdateWindow,
    updateStatusResponseSchema,
} from '@nemu/protocol'
import {
    EMPTY_REPLAY_WINDOW,
    openPush,
    openResponse,
    RelayCryptoError,
    type ReplayWindow,
    type RequestHeader,
    type RequestKeys,
    type SealedPush,
    type SealedRequest,
    type SealedResponse,
    sealedPushSchema,
    sealedResponseSchema,
    sealRequest,
    utf8Decode,
    utf8Encode,
} from '@nemu/protocol/relay-crypto'
import { z } from 'zod'
import {
    type AccessClientKeyStore,
    type AccessClientRecord,
    keysRefused,
    NOT_PAIRED_ERROR_CODE,
    SignedRefusal,
} from '../access-client-keys.ts'
import { createWebRelayCounter, type RelayCounter } from '../relay-counter.ts'
import type {
    CarriedEnvelope,
    CarrierEvent,
    EnvelopeCarrier,
} from './carrier.ts'
import type {
    ControllerTransport,
    ServiceLogTail,
    ServiceLogTailListener,
} from './types.ts'

type RelayReply = { requestId: string; message: ControllerReply }

type RelayExchange = {
    reply: RelayReply
    header: RequestHeader
    keys: RequestKeys
    controllerSigningKey: Uint8Array
}

type LiveWatch = {
    header: RequestHeader
    keys: RequestKeys
    controllerSigningKey: Uint8Array
    window: ReplayWindow
}

type LiveTail = LiveWatch & { listener: ServiceLogTailListener }

const serviceLogTailPushSchema = z.union(serviceLogTailPushSchemas)

const POLLED_WATCHES = 2

export type EnvelopeClientOptions = {
    carrier: EnvelopeCarrier
    controllerId: string
    keyStore: AccessClientKeyStore
    counter?: RelayCounter
    pollIntervalMs?: number
    commandTimeoutMs?: number
    watchRenewalMs?: number
    controllerProbeTimeoutMs?: number
}

const MAX_SEND_ATTEMPTS = 3

const RELAY_READS: ReadonlySet<ControllerRequest['type']> = new Set<
    ControllerRequest['type']
>([
    'getDevices',
    'getRooms',
    'listMembers',
    'listAccessClients',
    'listAccessClientApprovals',
    'getCapabilitySnapshot',
    'watchCapabilityChanges',
    'historyQuery',
    'getHomeMeterDesignation',
    'exportHistoryBackup',
    'releaseStatus',
    'localReleaseStatus',
    'getSession',
    'getSystemStatus',
    'getHealthTrend',
    'getServiceLog',
    'openUpdaterLink',
    'getBackupKey',
    'listBackups',
    'getRestoreOutcome',
    'getCloudBackupStatus',
    'getCloudRestoreProgress',
    'readLocalBackup',
    'uploadRestorePiece',
    'getUpdateWindow',
    'getControllerNetwork',
    'listControllerWifiNetworks',
    ...AUTOMATION_READ_REQUESTS,
])

export class EnvelopeClient implements ControllerTransport {
    readonly mode: ControllerTransport['mode']

    private readonly carrier: EnvelopeCarrier
    private readonly controllerId: string
    private readonly keyStore: AccessClientKeyStore
    private counter: RelayCounter | null
    private readonly pollIntervalMs: number
    private readonly commandTimeoutMs: number
    private readonly listeners = new Set<(event: DeviceEvent) => void>()
    private readonly backgroundErrorListeners = new Set<
        (error: unknown) => void
    >()
    private readonly watchRenewalMs: number
    private readonly controllerProbeTimeoutMs: number
    private connected = false
    private readonly closed = new AbortController()
    private watchTimer: ReturnType<typeof setInterval> | null = null
    private arrivals = 0
    private readonly sleepers = new Set<() => void>()
    private carrierClosed = false
    private readonly closedListeners = new Set<() => void>()
    private carrierUnsub: (() => void) | null = null
    private watches: LiveWatch[] = []
    private readonly tails = new Map<string, LiveTail>()

    constructor(options: EnvelopeClientOptions) {
        this.carrier = options.carrier
        this.mode = options.carrier.mode
        this.controllerId = options.controllerId
        this.keyStore = options.keyStore
        this.counter = options.counter ?? null
        this.pollIntervalMs = options.pollIntervalMs ?? 1_000
        this.commandTimeoutMs = options.commandTimeoutMs ?? 20_000
        this.watchRenewalMs = options.watchRenewalMs ?? 20_000
        this.controllerProbeTimeoutMs =
            options.controllerProbeTimeoutMs ?? 10_000
    }

    private get pathName(): string {
        return this.mode === 'lan' ? 'Local link' : 'Relay'
    }

    async connect(): Promise<void> {
        const record = await this.record()
        await this.carrier.open(this.closed.signal)
        this.carrierUnsub =
            this.carrier.subscribe?.((event) => this.onCarrier(event)) ?? null
        await this.carrier.current(record, { force: true }).catch(() => {})
        if (this.closed.signal.aborted) throw this.carrier.notConnected()
        this.connected = true
        try {
            await this.renewCapabilityWatch(this.controllerProbeTimeoutMs)
        } catch (error) {
            this.connected = false
            throw this.closed.signal.aborted
                ? this.carrier.notConnected()
                : error
        }
        if (!this.connected) throw this.carrier.notConnected()
        this.watchTimer = setInterval(() => {
            void this.renewCapabilityWatch().catch((error: unknown) => {
                for (const listener of this.backgroundErrorListeners) {
                    listener(error)
                }
            })
        }, this.watchRenewalMs)
        void this.pushLoop()
    }

    disconnect(): void {
        this.closed.abort()
        this.connected = false
        if (this.watchTimer) {
            clearInterval(this.watchTimer)
            this.watchTimer = null
        }
        this.carrierUnsub?.()
        this.carrierUnsub = null
        this.wake()
        this.watches = []
        this.endTails()
    }

    onClosed(cb: () => void): () => void {
        this.closedListeners.add(cb)
        return () => {
            this.closedListeners.delete(cb)
        }
    }

    private onCarrier(event: CarrierEvent): void {
        this.arrivals += 1
        if (event === 'closed' && !this.carrierClosed) {
            this.carrierClosed = true
            this.endTails()
            for (const listener of this.closedListeners) listener()
        }
        this.wake()
    }

    private wake(): void {
        for (const sleeper of [...this.sleepers]) sleeper()
    }

    private nap(seen: number): Promise<void> {
        if (this.arrivals !== seen || !this.connected) return Promise.resolve()
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer)
                this.sleepers.delete(done)
                resolve()
            }
            const timer = setTimeout(done, this.pollIntervalMs)
            this.sleepers.add(done)
        })
    }

    async requestCapabilitySnapshot(): Promise<void> {
        const parsed = await this.request({ type: 'getCapabilitySnapshot' })
        if (parsed.message.type === 'capabilitySnapshot') {
            this.emit(parsed.message)
        }
    }

    async getDevices(): Promise<Device[]> {
        const parsed = await this.request({ type: 'getDevices' })
        if (
            parsed.message.type === 'devices' ||
            parsed.message.type === 'snapshot'
        ) {
            return parseDeviceList(parsed.message.devices)
        }
        this.throwIfCommandError(parsed, 'load the Devices')
        throw new Error('Unexpected Controller response for getDevices')
    }

    async getRooms(): Promise<Room[]> {
        const parsed = await this.request({ type: 'getRooms' })
        if (parsed.message.type === 'rooms') {
            return parsed.message.rooms
        }
        this.throwIfCommandError(parsed, 'load the Rooms')
        throw new Error('Unexpected Controller response for getRooms')
    }

    async queryHistory(query: HistoryQuery): Promise<HistoryQueryRead> {
        const parsed = await this.request({
            type: 'historyQuery',
            ...query,
        })
        if (
            parsed.message.type === 'historyQueryResult' ||
            parsed.message.type === 'historyQueryRestart'
        ) {
            return historyQueryReadSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'load the history')
        throw new Error('Unexpected Controller response for historyQuery')
    }

    async getHomeMeterDesignation(): Promise<HomeMeterDesignation | null> {
        const parsed = await this.request({ type: 'getHomeMeterDesignation' })
        if (parsed.message.type === 'homeMeterDesignation') {
            return homeMeterDesignationResultSchema.parse(parsed.message)
                .designation
        }
        this.throwIfCommandError(parsed, 'read the Home meter')
        throw new Error(
            'Unexpected Controller response for getHomeMeterDesignation'
        )
    }

    async designateHomeMeter(
        selection: HomeMeterDesignationSelection
    ): Promise<HomeMeterDesignation> {
        const parsed = await this.request({
            type: 'designateHomeMeter',
            ...selection,
        })
        if (parsed.message.type === 'homeMeterDesignation') {
            const designation = homeMeterDesignationResultSchema.parse(
                parsed.message
            ).designation
            if (!designation) {
                throw new Error('Home meter designation was not saved')
            }
            return designation
        }
        this.throwIfCommandError(parsed, 'set the Home meter')
        throw new Error('Unexpected Controller response for designateHomeMeter')
    }

    async sendCommand(cmd: DeviceCommand): Promise<CommandResult> {
        const parsed = await this.request({
            type: 'command',
            deviceId: cmd.deviceId,
            payload: cmd.payload,
        })
        if (parsed.message.type === 'commandResult') {
            return {
                requestId: parsed.requestId,
                ok: parsed.message.ok,
                outcome: parsed.message.outcome,
                error: parsed.message.error,
            }
        }
        throw new Error('Unexpected Controller response for command')
    }

    async getSession(): Promise<SessionResponse> {
        const parsed = await this.request({ type: 'getSession' })
        if (parsed.message.type === 'session') {
            const { type: _, ...session } = parsed.message
            return sessionResponseSchema.parse(session)
        }
        this.throwIfCommandError(parsed, 'read your role in the Home')
        throw new Error('Unexpected Controller response for getSession')
    }

    async getReleaseStatus(): Promise<UpdateStatusResponse> {
        const parsed = await this.request({ type: 'releaseStatus' })
        if (parsed.message.type === 'releaseStatus') {
            return updateStatusResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'read the installed Release')
        throw new Error('Unexpected Controller response for releaseStatus')
    }

    async getLocalReleaseStatus(): Promise<LocalReleaseStatus> {
        const parsed = await this.request({ type: 'localReleaseStatus' })
        if (parsed.message.type === 'localReleaseStatus') {
            return localReleaseStatusSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'read the installed Release')
        throw new Error('Unexpected Controller response for localReleaseStatus')
    }

    async openUpdaterLink(offer: string): Promise<unknown> {
        const parsed = await this.request({ type: 'openUpdaterLink', offer })
        if (parsed.message.type === 'updaterLink') {
            const { type: _, ...signed } = parsed.message
            return signed
        }
        this.throwIfCommandError(parsed, 'open the Updater link')
        throw new Error('Unexpected response for openUpdaterLink')
    }

    async getSystemStatus(): Promise<SystemStatus> {
        const parsed = await this.request({ type: 'getSystemStatus' })
        if (parsed.message.type === 'systemStatus') {
            const { type: _, ...status } = parsed.message
            return systemStatusSchema.parse(status)
        }
        this.throwIfCommandError(parsed, 'read the System status')
        throw new Error('Unexpected Controller response for getSystemStatus')
    }

    async getHealthTrend(since?: string): Promise<HealthTrendPage> {
        const parsed = await this.request(
            since === undefined
                ? { type: 'getHealthTrend' }
                : { type: 'getHealthTrend', since }
        )
        if (parsed.message.type === 'healthTrend') {
            const { type: _, ...trend } = parsed.message
            return healthTrendPageSchema.parse(trend)
        }
        this.throwIfCommandError(parsed, 'read the Health trend')
        throw new Error('Unexpected Controller response for getHealthTrend')
    }

    async getServiceLog(
        request: ServiceLogRequest
    ): Promise<ServiceLogSnapshot> {
        const parsed = await this.request({ type: 'getServiceLog', ...request })
        if (parsed.message.type === 'serviceLogSnapshot') {
            const { type: _, ...snapshot } = parsed.message
            return serviceLogSnapshotSchema.parse(snapshot)
        }
        this.throwIfCommandError(parsed, 'read the Service log')
        throw new Error('Unexpected Controller response for getServiceLog')
    }

    async tailServiceLog(
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): Promise<ServiceLogTail> {
        const sent = await this.exchange({ type: 'tailServiceLog', ...request })
        const { message } = sent.reply
        if (message.type !== 'serviceLogTailStarted') {
            this.throwIfCommandError(sent.reply, 'tail the Service log')
            throw new Error('Unexpected response for tailServiceLog')
        }
        const { requestId } = sent.header
        this.tails.set(requestId, {
            header: sent.header,
            keys: sent.keys,
            controllerSigningKey: sent.controllerSigningKey,
            window: EMPTY_REPLAY_WINDOW,
            listener,
        })
        this.wake()
        return {
            snapshot: { lines: message.lines, truncated: message.truncated },
            close: () => {
                if (!this.tails.delete(requestId)) return
                void this.request({
                    type: 'endServiceLogTail',
                    requestId,
                }).catch(() => {})
                listener.onEnd('closed')
            },
        }
    }

    private endTails(reason: ServiceLogTailEndReason = 'lanLost'): void {
        const ended = [...this.tails.values()]
        this.tails.clear()
        for (const tail of ended) tail.listener.onEnd(reason)
    }

    async restartService(service: string): Promise<RestartServiceResponse> {
        const parsed = await this.request({ type: 'restartService', service })
        if (parsed.message.type === 'restartService') {
            return restartServiceResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'restart the service')
        throw new Error('Unexpected Controller response for restartService')
    }

    async installRelease(
        platformVersion?: string
    ): Promise<ApplyUpdateResponse> {
        const parsed = await this.request({
            type: 'installRelease',
            platformVersion,
        })
        if (parsed.message.type === 'installRelease') {
            return applyUpdateResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'install the Release')
        throw new Error('Unexpected Controller response for installRelease')
    }

    async rollbackRelease(): Promise<ApplyUpdateResponse> {
        const parsed = await this.request({ type: 'rollbackRelease' })
        if (parsed.message.type === 'rollbackRelease') {
            return applyUpdateResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'roll back the Release')
        throw new Error('Unexpected Controller response for rollbackRelease')
    }

    async installOsRelease(): Promise<ApplyUpdateResponse> {
        const parsed = await this.request({ type: 'installOsRelease' })
        if (parsed.message.type === 'installOsRelease') {
            return applyUpdateResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'install the OS release')
        throw new Error('Unexpected Controller response for installOsRelease')
    }

    async switchReleaseChannel(
        channel: ReleaseChannel
    ): Promise<SwitchReleaseChannelResponse> {
        const parsed = await this.request({
            type: 'switchReleaseChannel',
            channel,
        })
        if (parsed.message.type === 'switchReleaseChannel') {
            return switchReleaseChannelResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'switch the Release channel')
        throw new Error(
            'Unexpected Controller response for switchReleaseChannel'
        )
    }

    async renameDevice(request: RenameDeviceRequest): Promise<Device> {
        return this.expectDevice(
            {
                type: 'renameDevice',
                ...renameDeviceRequestSchema.parse(request),
            },
            'rename the Device'
        )
    }

    async assignRoom(request: AssignRoomRequest): Promise<Device> {
        return this.expectDevice(
            { type: 'assignRoom', ...assignRoomRequestSchema.parse(request) },
            'change the Room'
        )
    }

    async removeDevice(deviceId: string): Promise<void> {
        await this.expectOk(
            { type: 'removeDevice', deviceId },
            'remove the Device'
        )
    }

    async forgetDevice(deviceId: string): Promise<void> {
        await this.removeDevice(deviceId)
    }

    async patchDevice(
        deviceId: string,
        patch: PatchDeviceRequest
    ): Promise<Device> {
        const rename =
            patch.name === undefined
                ? undefined
                : renameDeviceRequestSchema.parse({
                      deviceId,
                      name: patch.name,
                  })
        let device: Device | undefined
        if (patch.roomId !== undefined) {
            device = await this.assignRoom({ deviceId, roomId: patch.roomId })
        }
        if (rename) {
            device = await this.renameDevice(rename)
        }
        if (!device) throw new Error('name or roomId is required')
        return device
    }

    async patchOutlet(
        deviceId: string,
        outletId: string,
        patch: PatchOutletRequest
    ): Promise<void> {
        await this.expectOk(
            {
                type: 'patchOutlet',
                deviceId,
                outletId,
                ...patchOutletRequestSchema.parse(patch),
            },
            'rename the outlet'
        )
    }

    async createRoom(request: CreateRoomRequest): Promise<Room> {
        return this.expectRoom(
            { type: 'createRoom', ...createRoomRequestSchema.parse(request) },
            'create the Room'
        )
    }

    async renameRoom(request: RenameRoomRequest): Promise<Room> {
        return this.expectRoom(
            { type: 'updateRoom', ...renameRoomRequestSchema.parse(request) },
            'rename the Room'
        )
    }

    async patchRoom(roomId: string, patch: PatchRoomRequest): Promise<Room> {
        return this.expectRoom(
            {
                type: 'updateRoom',
                roomId,
                ...patchRoomRequestSchema.parse(patch),
            },
            'update the Room'
        )
    }

    async deleteRoom(
        roomId: string,
        destinationRoomId: string | null
    ): Promise<void> {
        await this.expectOk(
            { type: 'deleteRoom', roomId, destinationRoomId },
            'delete the Room'
        )
    }

    async permitJoin(seconds: number): Promise<PermitJoinResponse> {
        const parsed = await this.request({
            type: 'permitJoin',
            ...permitJoinRequestSchema.parse({ seconds }),
        })
        if (parsed.message.type === 'permitJoin') {
            return permitJoinResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'open the Zigbee network')
        throw new Error('Unexpected Controller response for permitJoin')
    }

    async commissionMatter(
        request: CommissionRequest
    ): Promise<CommissionResponse> {
        const parsed = await this.request({
            type: 'commissionMatter',
            ...commissionRequestSchema.parse(request),
        })
        if (parsed.message.type === 'commissionMatter') {
            return { ok: parsed.message.ok }
        }
        this.throwIfCommandError(parsed, 'start adding the Matter Device')
        throw new Error('Unexpected Controller response for commissionMatter')
    }

    async getMatterWifi(): Promise<MatterWifiResponse> {
        return this.expectMatterWifi(
            { type: 'getMatterWifi' },
            'read the Matter Wi-Fi network'
        )
    }

    async saveMatterWifi(
        request: SaveMatterWifiRequest
    ): Promise<MatterWifiResponse> {
        return this.expectMatterWifi(
            {
                type: 'saveMatterWifi',
                ...saveMatterWifiRequestSchema.parse(request),
            },
            'save the Matter Wi-Fi network'
        )
    }

    private async expectMatterWifi(
        message: ControllerRequest,
        action: string
    ): Promise<MatterWifiResponse> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'matterWifi') {
            const { type: _, ...wifi } = parsed.message
            return wifi
        }
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected Controller response for ${message.type}`)
    }

    async cancelMatterCommission(): Promise<CommissionResponse> {
        const parsed = await this.request({ type: 'cancelMatterCommission' })
        if (parsed.message.type === 'cancelMatterCommission') {
            return { ok: parsed.message.ok }
        }
        this.throwIfCommandError(parsed, 'stop adding the Matter Device')
        throw new Error(
            'Unexpected Controller response for cancelMatterCommission'
        )
    }

    private async expectDevice(
        message: ControllerRequest,
        action: string
    ): Promise<Device> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'device') return parsed.message.device
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected Controller response for ${message.type}`)
    }

    private async expectRoom(
        message: ControllerRequest,
        action: string
    ): Promise<Room> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'room') return parsed.message.room
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected Controller response for ${message.type}`)
    }

    private async expectOk(
        message: ControllerRequest,
        action: string
    ): Promise<void> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'commandResult' && parsed.message.ok) return
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected Controller response for ${message.type}`)
    }

    async getMembers(): Promise<HouseholdMember[]> {
        const parsed = await this.request({ type: 'listMembers' })
        if (parsed.message.type === 'members') {
            return parsed.message.members
        }
        this.throwIfCommandError(parsed, 'load the people in this Home')
        throw new Error('Unexpected Controller response for listMembers')
    }

    async inviteMember(email: string): Promise<HouseholdMember> {
        const parsed = await this.request({ type: 'inviteMember', email })
        if (parsed.message.type === 'member') {
            return householdMemberSchema.parse(parsed.message.member)
        }
        this.throwIfCommandError(parsed, 'invite this person')
        throw new Error('Unexpected Controller response for inviteMember')
    }

    async setMemberRole(
        memberId: string,
        role: MembershipRole
    ): Promise<HouseholdMember> {
        return (
            await this.expect(
                { type: 'setMemberRole', memberId, role },
                'member',
                'change their role'
            )
        ).member
    }

    async getBackupKey(): Promise<BackupKeyReply> {
        return await this.expect(
            { type: 'getBackupKey' },
            'backupKey',
            'read the Backup key'
        )
    }

    async listBackups(): Promise<BackupList> {
        const { type: _, ...list } = await this.expect(
            { type: 'listBackups' },
            'backups',
            'load the backups'
        )
        return list
    }

    async deleteLocalBackup(backupId: string): Promise<void> {
        await this.expect(
            { type: 'deleteLocalBackup', backupId },
            'localBackupDeleted',
            'delete the backup record'
        )
    }

    async saveLocalBackup(): Promise<{ downloadId: string }> {
        const { downloadId } = await this.expect(
            { type: 'saveLocalBackup' },
            'localBackupStarted',
            'save a backup'
        )
        return { downloadId }
    }

    async readLocalBackup(
        downloadId: string,
        offset: number
    ): Promise<LocalBackupPiece> {
        const { type: _, ...piece } = await this.expect(
            { type: 'readLocalBackup', downloadId, offset },
            'localBackupPiece',
            'read the backup'
        )
        return piece
    }

    async beginRestore(request: BeginRestoreRequest): Promise<RestoreUpload> {
        const { uploadId, pieceBytes } = await this.expect(
            { type: 'beginRestore', ...request },
            'restoreUpload',
            'start the restore'
        )
        return { uploadId, pieceBytes }
    }

    async uploadRestorePiece(piece: RestorePiece): Promise<RestorePieceAnswer> {
        const { type: _, ...answer } = await this.expect(
            { type: 'uploadRestorePiece', ...piece },
            'restoreProgress',
            'send the backup'
        )
        return answer
    }

    async getRestoreOutcome(): Promise<RestoreOutcome | null> {
        return (
            await this.expect(
                { type: 'getRestoreOutcome' },
                'restoreOutcome',
                'read the restore outcome'
            )
        ).restore
    }

    async getCloudBackupStatus(): Promise<CloudBackupStatus> {
        return await this.cloudBackupStatus(
            { type: 'getCloudBackupStatus' },
            'read the Cloud backup settings'
        )
    }

    async setCloudBackup(on: boolean): Promise<CloudBackupStatus> {
        return await this.cloudBackupStatus(
            { type: 'setCloudBackup', on },
            'turn Cloud backup on or off'
        )
    }

    async setCloudBackupTime(time: string): Promise<CloudBackupStatus> {
        return await this.cloudBackupStatus(
            { type: 'setCloudBackupTime', time },
            'set the Cloud backup time'
        )
    }

    async backUpNow(): Promise<CloudBackupStatus> {
        return await this.cloudBackupStatus(
            { type: 'backUpNow' },
            'take a Cloud backup'
        )
    }

    private async cloudBackupStatus(
        request: Extract<
            ControllerRequest,
            {
                type:
                    | 'getCloudBackupStatus'
                    | 'setCloudBackup'
                    | 'setCloudBackupTime'
                    | 'backUpNow'
            }
        >,
        action: string
    ): Promise<CloudBackupStatus> {
        const { type: _, ...status } = await this.expect(
            request,
            'cloudBackupStatus',
            action
        )
        return status
    }

    async restoreCloudBackup(
        request: RestoreCloudBackupRequest
    ): Promise<CloudRestoreProgress | null> {
        return (
            await this.expect(
                { type: 'restoreCloudBackup', ...request },
                'cloudRestoreProgress',
                'restore the Cloud backup'
            )
        ).progress
    }

    async getCloudRestoreProgress(): Promise<CloudRestoreProgress | null> {
        return (
            await this.expect(
                { type: 'getCloudRestoreProgress' },
                'cloudRestoreProgress',
                'read the Cloud backup restore'
            )
        ).progress
    }

    async getUpdateWindow(): Promise<UpdateWindow> {
        const { type: _, ...window } = await this.expect(
            { type: 'getUpdateWindow' },
            'updateWindow',
            'read the Update window'
        )
        return window
    }

    async setUpdateWindow({ start, end }: UpdateWindow): Promise<UpdateWindow> {
        const { type: _, ...window } = await this.expect(
            { type: 'setUpdateWindow', start, end },
            'updateWindow',
            'set the Update window'
        )
        return window
    }

    async getControllerNetwork(): Promise<ControllerNetwork> {
        return (
            await this.expect(
                { type: 'getControllerNetwork' },
                'controllerNetwork',
                'read the Controller’s network'
            )
        ).network
    }

    async listControllerWifiNetworks(): Promise<ControllerWifiNetwork[]> {
        return (
            await this.expect(
                { type: 'listControllerWifiNetworks' },
                'controllerWifiNetworks',
                'list Wi-Fi networks'
            )
        ).networks
    }

    async joinControllerWifi({
        ssid,
        password,
    }: JoinControllerWifiRequest): Promise<ControllerNetwork> {
        return (
            await this.expect(
                { type: 'joinControllerWifi', ssid, password },
                'controllerNetwork',
                'join the Wi-Fi network'
            )
        ).network
    }

    async confirmControllerWifi(changeId: string): Promise<ControllerNetwork> {
        return (
            await this.expect(
                { type: 'confirmControllerWifi', changeId },
                'controllerNetwork',
                'keep the Wi-Fi network'
            )
        ).network
    }

    async forgetControllerWifi(): Promise<ControllerNetwork> {
        return (
            await this.expect(
                { type: 'forgetControllerWifi' },
                'controllerNetwork',
                'forget the Wi-Fi network'
            )
        ).network
    }

    async replaceRecoveryKey(): Promise<string> {
        return (
            await this.expect(
                { type: 'replaceRecoveryKey' },
                'recoveryKey',
                'replace the Recovery Key'
            )
        ).recoveryKey
    }

    async removeMember(memberId: string): Promise<void> {
        const parsed = await this.request({ type: 'removeMember', memberId })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'remove this person')
        throw new Error('Unexpected Controller response for removeMember')
    }

    async listAccessClients(): Promise<AccessClient[]> {
        const parsed = await this.request({ type: 'listAccessClients' })
        if (parsed.message.type === 'accessClients') {
            return parsed.message.accessClients.map((client) =>
                accessClientSchema.parse(client)
            )
        }
        this.throwIfCommandError(parsed, 'load the phones and browsers')
        throw new Error('Unexpected Controller response for listAccessClients')
    }

    async revokeAccessClient(accessClientId: string): Promise<void> {
        const parsed = await this.request({
            type: 'revokeAccessClient',
            accessClientId,
        })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'revoke this phone or browser')
        throw new Error('Unexpected Controller response for revokeAccessClient')
    }

    async listAccessClientApprovals(): Promise<AccessClientApproval[]> {
        const parsed = await this.request({ type: 'listAccessClientApprovals' })
        if (parsed.message.type === 'accessClientApprovals') {
            return parsed.message.approvals.map((approval) =>
                accessClientApprovalSchema.parse(approval)
            )
        }
        this.throwIfCommandError(parsed, 'load the approval requests')
        throw new Error(
            'Unexpected Controller response for listAccessClientApprovals'
        )
    }

    async decideAccessClientApproval(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval> {
        const parsed = await this.request({
            type: 'decideAccessClientApproval',
            approvalId,
            decision,
        })
        if (parsed.message.type === 'accessClientApproval') {
            return accessClientApprovalSchema.parse(parsed.message.approval)
        }
        this.throwIfCommandError(parsed, 'answer the approval request')
        throw new Error(
            'Unexpected Controller response for decideAccessClientApproval'
        )
    }

    async approveChannelHandoff(
        handoff: Omit<ChannelHandoffRequest, 'type'>
    ): Promise<ApprovedChannelHandoff> {
        const parsed = await this.request({
            type: 'approveChannelHandoff',
            ...handoff,
        })
        if (parsed.message.type === 'channelHandoff') {
            return approvedChannelHandoffSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'approve the Channel handoff')
        throw new Error(
            'Unexpected Controller response for approveChannelHandoff'
        )
    }

    async revokeCurrentAccessClient(): Promise<void> {
        const parsed = await this.request({ type: 'revokeCurrent' })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'remove this phone or browser')
        throw new Error('Unexpected Controller response for revokeCurrent')
    }

    async leaveHome(): Promise<void> {
        const parsed = await this.request({ type: 'leaveHome' })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'leave the Home')
        throw new Error('Unexpected Controller response for leaveHome')
    }

    async listAutomations(): Promise<AutomationSummary[]> {
        return (
            await this.expect(
                { type: 'listAutomations' },
                'automations',
                'load the Automations'
            )
        ).automations
    }

    async listDeviceStateFields(): Promise<DeviceStateFields[]> {
        return (
            await this.expect(
                { type: 'listDeviceStateFields' },
                'deviceStateFields',
                'read what the Devices can do'
            )
        ).devices
    }

    async getAutomation(automationId: string): Promise<Automation> {
        return (
            await this.expect(
                { type: 'getAutomation', automationId },
                'automation',
                'read the Automation'
            )
        ).automation
    }

    async createAutomation(automation: AutomationInput): Promise<Automation> {
        return (
            await this.expect(
                { type: 'createAutomation', automation },
                'automation',
                'create the Automation'
            )
        ).automation
    }

    async updateAutomation(
        automationId: string,
        automation: AutomationInput
    ): Promise<Automation> {
        return (
            await this.expect(
                { type: 'updateAutomation', automationId, automation },
                'automation',
                'save the Automation'
            )
        ).automation
    }

    async deleteAutomation(automationId: string): Promise<void> {
        await this.expect(
            { type: 'deleteAutomation', automationId },
            'automationDeleted',
            'delete the Automation'
        )
    }

    async setAutomationEnabled(
        automationId: string,
        enabled: boolean
    ): Promise<Automation> {
        return (
            await this.expect(
                { type: 'setAutomationEnabled', automationId, enabled },
                'automation',
                enabled ? 'enable the Automation' : 'disable the Automation'
            )
        ).automation
    }

    async runAutomationNow(automationId: string): Promise<AutomationRun> {
        return (
            await this.expect(
                { type: 'runAutomationNow', automationId },
                'automationRun',
                'run the Automation'
            )
        ).run
    }

    async listAutomationRuns(
        automationId: string,
        page: { cursor?: string; limit?: number } = {}
    ): Promise<AutomationRunsPage> {
        const { runs, nextCursor } = await this.expect(
            { type: 'listAutomationRuns', automationId, ...page },
            'automationRuns',
            'load the run history'
        )
        return { runs, nextCursor }
    }

    async getAutomationAttention(): Promise<AutomationAttention> {
        const { items, timezone } = await this.expect(
            { type: 'getAutomationAttention' },
            'automationAttention',
            'read what needs attention'
        )
        return { items, timezone }
    }

    async getHomeTimezone(): Promise<HomeTimezone> {
        const { type: _, ...timezone } = await this.expect(
            { type: 'getHomeTimezone' },
            'homeTimezone',
            'read the Home timezone'
        )
        return timezone
    }

    async setHomeTimezone(timezone: string): Promise<HomeTimezone> {
        const { type: _, ...reply } = await this.expect(
            { type: 'setHomeTimezone', timezone },
            'homeTimezone',
            'set the Home timezone'
        )
        return reply
    }

    async getHomeLocation(): Promise<HomeLocation | null> {
        return (
            await this.expect(
                { type: 'getHomeLocation' },
                'homeLocation',
                'read the Home location'
            )
        ).location
    }

    async setHomeLocation(location: HomeLocation): Promise<HomeLocation> {
        const { location: saved } = await this.expect(
            {
                type: 'setHomeLocation',
                latitude: roundCoordinate(location.latitude),
                longitude: roundCoordinate(location.longitude),
            },
            'homeLocation',
            'set the Home location'
        )
        if (!saved) throw new Error('The Home location was not saved')
        return saved
    }

    async clearHomeLocation(): Promise<void> {
        await this.expect(
            { type: 'clearHomeLocation' },
            'homeLocation',
            'clear the Home location'
        )
    }

    private async expect<T extends ControllerReply['type']>(
        message: ControllerRequest,
        type: T,
        action: string
    ): Promise<Extract<ControllerReply, { type: T }>> {
        const parsed = await this.request(message)
        if (parsed.message.type === type) {
            return parsed.message as Extract<ControllerReply, { type: T }>
        }
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected Controller response for ${message.type}`)
    }

    private throwIfCommandError(parsed: RelayReply, action: string): void {
        if (parsed.message.type === 'commandResult' && !parsed.message.ok) {
            throw new SignedRefusal(
                parsed.message.error?.code ?? 'relay_error',
                parsed.message.error?.message ?? `Couldn’t ${action}`,
                undefined,
                parsed.message.error?.details
            )
        }
    }

    private async record(): Promise<AccessClientRecord> {
        const record = await this.keyStore.load(this.controllerId)
        if (!record) {
            throw new ApiError(
                NOT_PAIRED_ERROR_CODE,
                'This phone or browser isn’t paired with this Home. Pair it again at home.'
            )
        }
        return record
    }

    private async request(message: ControllerRequest): Promise<RelayReply> {
        return (await this.exchange(message)).reply
    }

    private async exchange(
        message: ControllerRequest,
        timeoutMs = this.commandTimeoutMs
    ): Promise<RelayExchange> {
        const action = controllerRequestSchema.parse(message)
        if (
            this.carrier.mode === 'relay' &&
            LOCAL_LINK_ONLY_REQUESTS.has(action.type)
        ) {
            throw new ApiError(
                'needs_local_link',
                'This needs the Home network. Connect to it and try again.'
            )
        }
        let record = await this.carrier.current(await this.record())
        const write = !RELAY_READS.has(action.type)
        if (write && !this.carrier.isReady()) {
            throw this.carrier.notConnected()
        }

        const requestId = crypto.randomUUID()
        const plaintext = utf8Encode(JSON.stringify(action))
        const deadline = Date.now() + timeoutMs
        let enrollment = record.enrollment
        this.counter ??= createWebRelayCounter({
            controllerId: this.controllerId,
            accessClientId: enrollment.accessClientId,
        })
        const counter = this.counter
        for (let attempt = 1; ; attempt++) {
            const header: RequestHeader = {
                controllerId: this.controllerId,
                identityEpoch: enrollment.identityEpoch ?? 1,
                accessClientId: enrollment.accessClientId,
                requestId,
                counter: await counter.next(),
                expiresAt: deadline,
            }
            const { sealed, keys } = await sealRequest({
                header,
                plaintext,
                controllerEncryptionKey: enrollment.controllerEncryptionKey,
                accessClientSigner: record.keys.signer,
            })
            await this.carrier.send(record, sealed, deadline)
            const reply = await this.waitForReply(
                sealed,
                keys,
                enrollment.controllerSigningKey,
                deadline
            )
            const done = (): RelayExchange => ({
                reply: this.delivered(reply),
                header,
                keys,
                controllerSigningKey: enrollment.controllerSigningKey,
            })
            if (attempt >= MAX_SEND_ATTEMPTS) return done()
            const fix = refusalFix(reply.message)
            if (fix?.identityEpoch !== undefined) {
                enrollment = { ...enrollment, identityEpoch: fix.identityEpoch }
                record = { keys: record.keys, enrollment }
                await this.keyStore.save(record)
                continue
            }
            if (fix?.highestCounter !== undefined) {
                await counter.advancePast(fix.highestCounter)
                continue
            }
            return done()
        }
    }

    private delivered(reply: RelayReply): RelayReply {
        if (reply.message.type === 'commandResult') {
            this.emit({
                type: 'commandResult',
                requestId: reply.requestId,
                ok: reply.message.ok,
                outcome: reply.message.outcome,
                error: reply.message.error,
            })
        }
        return reply
    }

    private acknowledge(ids: string[]): void {
        if (ids.length === 0) return
        this.carrier.acknowledge(ids)
    }

    subscribeEvents(cb: (event: DeviceEvent) => void): () => void {
        this.listeners.add(cb)
        return () => {
            this.listeners.delete(cb)
        }
    }

    onBackgroundError(cb: (error: unknown) => void): () => void {
        this.backgroundErrorListeners.add(cb)
        return () => {
            this.backgroundErrorListeners.delete(cb)
        }
    }

    private emit(event: DeviceEvent): void {
        for (const listener of this.listeners) {
            listener(event)
        }
    }

    private async renewCapabilityWatch(
        timeoutMs = this.commandTimeoutMs
    ): Promise<void> {
        if (!this.connected) return
        const current = this.watches.at(-1)
        const sent = await this.exchange(
            {
                type: 'watchCapabilityChanges',
                ...(current ? { renews: current.header.requestId } : {}),
            },
            timeoutMs
        )
        if (!this.connected) return
        const { message } = sent.reply
        if (message.type === 'capabilityWatchAck') {
            this.watches = [
                ...this.watches.slice(1 - POLLED_WATCHES),
                {
                    header: sent.header,
                    keys: sent.keys,
                    controllerSigningKey: sent.controllerSigningKey,
                    window: EMPTY_REPLAY_WINDOW,
                },
            ]
            return
        }
        if (message.type !== 'commandResult') return
        const reason = pairAgainReasonSchema.safeParse(message.error?.code)
        if (!reason.success || !keysRefused(reason.data)) return
        this.watches = []
        this.throwIfCommandError(sent.reply, 'watch capability changes')
    }

    private async pushLoop(): Promise<void> {
        while (this.connected) {
            const seen = this.arrivals
            await this.pollPushes()
            await this.nap(seen)
        }
    }

    private async pollPushes(): Promise<void> {
        const watches = this.watches
        const tails = [...this.tails.values()]
        const first = watches[0] ?? tails[0]
        if (!first) return
        let docs: CarriedEnvelope[]
        try {
            docs = await this.carrier.read(first.header.accessClientId, [
                ...watches.map((watch) => watch.header.requestId),
                ...tails.map((tail) => tail.header.requestId),
            ])
        } catch {
            return
        }
        const read: string[] = []
        const pushesOf = (requestId: string) =>
            docs
                .flatMap((doc) => {
                    if (doc.kind !== 'push') return []
                    const sealed = sealedPushSchema.safeParse(doc.sealed)
                    if (!sealed.success) {
                        if (!read.includes(doc.id)) read.push(doc.id)
                        return []
                    }
                    return sealed.data.header.requestId === requestId
                        ? [{ id: doc.id, sealed: sealed.data }]
                        : []
                })
                .sort(
                    (a, b) => a.sealed.header.counter - b.sealed.header.counter
                )
        let gap = false
        for (const watch of watches) {
            for (const doc of pushesOf(watch.header.requestId)) {
                read.push(doc.id)
                const highest = watch.window.highest
                const event = openGenuinePush(
                    watch,
                    doc.sealed,
                    capabilityWatchPushSchema
                )
                if (!event) continue
                if (watch.window.highest > highest + 1) gap = true
                this.emit(event)
            }
        }
        for (const tail of tails) {
            for (const doc of pushesOf(tail.header.requestId)) {
                read.push(doc.id)
                const push = openGenuinePush(
                    tail,
                    doc.sealed,
                    serviceLogTailPushSchema
                )
                if (!push || !this.tails.has(tail.header.requestId)) continue
                if (push.type === 'serviceLogLine') {
                    tail.listener.onLine(push.line)
                    continue
                }
                this.tails.delete(tail.header.requestId)
                tail.listener.onEnd(push.reason)
            }
        }
        this.acknowledge(read)
        if (gap && this.connected) {
            await this.requestCapabilitySnapshot().catch(() => {})
        }
    }

    private waitForReply(
        request: SealedRequest,
        keys: RequestKeys,
        controllerSigningKey: Uint8Array,
        deadline: number
    ): Promise<RelayReply> {
        const { header } = request
        const { requestId } = header
        return new Promise((resolve, reject) => {
            const tick = async () => {
                if (this.carrierClosed) {
                    reject(
                        new ApiError(
                            'network_error',
                            'The connection closed before the Controller answered'
                        )
                    )
                    return
                }
                if (!this.connected) {
                    reject(new Error(`${this.pathName} transport disconnected`))
                    return
                }
                const seen = this.arrivals
                if (Date.now() > deadline) {
                    reject(new Error(`${this.pathName} command timed out`))
                    return
                }
                try {
                    const docs = await this.carrier.read(
                        header.accessClientId,
                        [requestId]
                    )
                    const discard: string[] = []
                    for (const doc of docs) {
                        if (doc.kind !== 'response') continue
                        const sealed = sealedResponseSchema.safeParse(
                            doc.sealed
                        )
                        const message = sealed.success
                            ? openReply(
                                  sealed.data,
                                  request,
                                  keys,
                                  controllerSigningKey
                              )
                            : null
                        if (!message) {
                            discard.push(doc.id)
                            continue
                        }
                        this.acknowledge([...discard, doc.id])
                        resolve({ requestId, message })
                        return
                    }
                    this.acknowledge(discard)
                } catch {}
                void this.nap(seen).then(tick)
            }
            void tick()
        })
    }
}

function openGenuinePush<T>(
    watch: LiveWatch,
    sealed: SealedPush,
    schema: z.ZodType<T>
): T | null {
    const counter = sealed.header?.counter
    if (typeof counter !== 'number' || counter <= watch.window.highest) {
        return null
    }
    try {
        const opened = openPush({
            sealed,
            watch: watch.header,
            keys: watch.keys,
            controllerSigningKey: watch.controllerSigningKey,
            window: watch.window,
        })
        const text = utf8Decode(opened.plaintext)
        if (text === null) return null
        const parsed = schema.safeParse(JSON.parse(text))
        if (!parsed.success) return null
        watch.window = opened.window
        return parsed.data
    } catch (error) {
        if (error instanceof RelayCryptoError || error instanceof SyntaxError) {
            return null
        }
        throw error
    }
}

function openReply(
    sealed: SealedResponse,
    request: SealedRequest,
    keys: RequestKeys,
    controllerSigningKey: Uint8Array
): ControllerReply | null {
    try {
        const plaintext = openResponse({
            sealed,
            request,
            keys,
            controllerSigningKey,
        })
        const text = utf8Decode(plaintext)
        if (text === null) return null
        const parsed = controllerReplySchema.safeParse(JSON.parse(text))
        return parsed.success ? parsed.data : null
    } catch (error) {
        if (error instanceof RelayCryptoError || error instanceof SyntaxError) {
            return null
        }
        throw error
    }
}

function refusalFix(
    message: ControllerReply
): { identityEpoch?: number; highestCounter?: number } | null {
    if (message.type !== 'commandResult' || message.ok) return null
    const details = message.error?.details
    switch (message.error?.code) {
        case 'retired_epoch': {
            const parsed = epochFixSchema.safeParse(details)
            return parsed.success ? parsed.data : null
        }
        case 'replayed':
        case 'outside_window': {
            const parsed = counterFixSchema.safeParse(details)
            return parsed.success ? parsed.data : null
        }
        default:
            return null
    }
}

const safeCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const epochFixSchema = z.object({ identityEpoch: safeCount })
const counterFixSchema = z.object({ highestCounter: safeCount })
