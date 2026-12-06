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
    type ControllerReply,
    type ControllerRequest,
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
    LOCAL_LINK_ONLY_REQUESTS,
    type LocalBackupPiece,
    type LocalReleaseStatus,
    localReleaseStatusSchema,
    type MatterWifiResponse,
    type MembershipRole,
    type PatchDeviceRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    pairAgainReasonSchema,
    parseDeviceList,
    patchRoomRequestSchema,
    permitJoinRequestSchema,
    permitJoinResponseSchema,
    type ReleaseChannel,
    type RenameDeviceRequest,
    type RenameRoomRequest,
    type RestoreCloudBackupRequest,
    type RestoreOutcome,
    type RestorePiece,
    type RestorePieceAnswer,
    type RestoreUpload,
    type Room,
    renameDeviceRequestSchema,
    renameRoomRequestSchema,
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

/** A reply, opened and checked against the pinned Controller key. */
type RelayReply = { requestId: string; message: ControllerReply }

/** A request's final attempt: its header and exported keys, and the reply. */
type RelayExchange = {
    reply: RelayReply
    header: RequestHeader
    keys: RequestKeys
    controllerSigningKey: Uint8Array
}

/**
 * A capability watch the Controller holds for this transport: the
 * registering request's header and keys, and the pushes applied so far.
 */
type LiveWatch = {
    header: RequestHeader
    keys: RequestKeys
    controllerSigningKey: Uint8Array
    window: ReplayWindow
}

/** A Service log tail Core streams down this carrier, as a watch's pushes. */
type LiveTail = LiveWatch & { listener: ServiceLogTailListener }

const serviceLogTailPushSchema = z.union(serviceLogTailPushSchemas)

/**
 * Watches polled at once: the current one, and the one it renewed, whose
 * pushes sealed before the renewal may still be on the carrier.
 */
const POLLED_WATCHES = 2

export type EnvelopeClientOptions = {
    carrier: EnvelopeCarrier
    controllerId: string
    /** This Access Client's keys and the Controller keys pinned at pairing. */
    keyStore: AccessClientKeyStore
    /**
     * Where counters come from. Defaults to `createWebRelayCounter`: one
     * sequence per Access Client, shared by every tab and carrier.
     */
    counter?: RelayCounter
    pollIntervalMs?: number
    commandTimeoutMs?: number
    /** How often the capability watch is renewed. The Controller's TTL is 45 s. */
    watchRenewalMs?: number
    /** How long `connect()` waits for the Controller to answer. */
    controllerProbeTimeoutMs?: number
}

/** Sends of one request: a refusal that names a fix gets one more try each. */
const MAX_SEND_ATTEMPTS = 3

/**
 * Requests that change nothing. Every other request is a write, which must
 * fail while disconnected instead of being held and sent later.
 */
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
    // Pieces go by offset, so sending one again changes nothing.
    'readLocalBackup',
    'uploadRestorePiece',
    ...AUTOMATION_READ_REQUESTS,
])

/**
 * One envelope client over any carrier (ADR-0001, ADR-0044). Every request
 * is encrypted to the Controller key pinned at pairing and signed with this
 * Access Client's key; every reply is opened and checked against the pinned
 * Controller key. The carrier sees only the clear header, and no bearer
 * token is ever sent. Live changes arrive as sealed pushes on a capability
 * watch (NEM-132): each is sealed with the key exported from the watch
 * request and a counter nonce, and signed by the Controller. A push only
 * counts when it opens with that key, verifies against the pinned
 * Controller key, and carries a counter above every push already applied,
 * so a replayed or reordered push is dropped.
 */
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
    /** Aborted by `disconnect()`, which also cancels a pending `connect()`. */
    private readonly closed = new AbortController()
    private watchTimer: ReturnType<typeof setInterval> | null = null
    /** Counts carrier events, so a wait can tell it missed one. */
    private arrivals = 0
    private readonly sleepers = new Set<() => void>()
    private carrierClosed = false
    private readonly closedListeners = new Set<() => void>()
    private carrierUnsub: (() => void) | null = null
    /** Live watches, oldest first; at most `POLLED_WATCHES`. */
    private watches: LiveWatch[] = []
    /** Live Service log tails, by their request's requestId. */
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

    /** The path this client's requests take, as errors name it. */
    private get pathName(): string {
        return this.mode === 'lan' ? 'Local link' : 'Relay'
    }

    async connect(): Promise<void> {
        // Without keys for this Home there is nothing to seal with.
        const record = await this.record()
        await this.carrier.open(this.closed.signal)
        this.carrierUnsub =
            this.carrier.subscribe?.((event) => this.onCarrier(event)) ?? null
        // Address the current identity epoch from the first request. An
        // ended Membership surfaces on the first request instead.
        await this.carrier.current(record, { force: true }).catch(() => {})
        if (this.closed.signal.aborted) throw this.carrier.notConnected()
        this.connected = true
        // Reaching the carrier says nothing of the Controller. Its answer to the
        // first watch, signed with its pinned key, proves it is there.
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
                // The next renewal retries; a refusal of these keys reaches
                // the connection now rather than on the next request.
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

    /**
     * Waits one poll interval, or less once the carrier hands over an
     * envelope or closes. Returns at once if that happened since `seen`.
     */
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
        this.throwIfCommandError(parsed, 'load Devices')
        throw new Error('Unexpected relay response for getDevices')
    }

    async getRooms(): Promise<Room[]> {
        const parsed = await this.request({ type: 'getRooms' })
        if (parsed.message.type === 'rooms') {
            return parsed.message.rooms
        }
        this.throwIfCommandError(parsed, 'load Rooms')
        throw new Error('Unexpected relay response for getRooms')
    }

    /**
     * Returns the parsed series for the caller to hold. The transport does not
     * keep a copy after this promise settles.
     */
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
        this.throwIfCommandError(parsed, 'query history')
        throw new Error('Unexpected relay response for historyQuery')
    }

    async getHomeMeterDesignation(): Promise<HomeMeterDesignation | null> {
        const parsed = await this.request({ type: 'getHomeMeterDesignation' })
        if (parsed.message.type === 'homeMeterDesignation') {
            return homeMeterDesignationResultSchema.parse(parsed.message)
                .designation
        }
        this.throwIfCommandError(parsed, 'read the Home meter')
        throw new Error('Unexpected relay response for getHomeMeterDesignation')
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
        this.throwIfCommandError(parsed, 'designate the Home meter')
        throw new Error('Unexpected relay response for designateHomeMeter')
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
        throw new Error('Unexpected relay response for command')
    }

    async getSession(): Promise<SessionResponse> {
        const parsed = await this.request({ type: 'getSession' })
        if (parsed.message.type === 'session') {
            const { type: _, ...session } = parsed.message
            return sessionResponseSchema.parse(session)
        }
        this.throwIfCommandError(parsed, "read this session's role")
        throw new Error('Unexpected relay response for getSession')
    }

    async getReleaseStatus(): Promise<UpdateStatusResponse> {
        const parsed = await this.request({ type: 'releaseStatus' })
        if (parsed.message.type === 'releaseStatus') {
            return updateStatusResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'read the installed Release')
        throw new Error('Unexpected relay response for releaseStatus')
    }

    async getLocalReleaseStatus(): Promise<LocalReleaseStatus> {
        const parsed = await this.request({ type: 'localReleaseStatus' })
        if (parsed.message.type === 'localReleaseStatus') {
            return localReleaseStatusSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'read the installed Release')
        throw new Error('Unexpected relay response for localReleaseStatus')
    }

    /**
     * Asks Core to pass `offer` to the Updater (Local link only). Returns
     * Core's signed answer for the Updater, untrusted until verified.
     */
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
        throw new Error('Unexpected relay response for getSystemStatus')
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
        throw new Error('Unexpected relay response for getHealthTrend')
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
        throw new Error('Unexpected relay response for getServiceLog')
    }

    /**
     * A live Service log tail (ADR-0042), on a Local link only. Core
     * answers with the snapshot and pushes each later line under this
     * request's keys. The tail ends with `lanLost` when this carrier does.
     */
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

    /** Every tail ends with the carrier it runs on. */
    private endTails(reason: ServiceLogTailEndReason = 'lanLost'): void {
        const ended = [...this.tails.values()]
        this.tails.clear()
        for (const tail of ended) tail.listener.onEnd(reason)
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
        throw new Error('Unexpected relay response for installRelease')
    }

    async rollbackRelease(): Promise<ApplyUpdateResponse> {
        const parsed = await this.request({ type: 'rollbackRelease' })
        if (parsed.message.type === 'rollbackRelease') {
            return applyUpdateResponseSchema.parse(parsed.message)
        }
        this.throwIfCommandError(parsed, 'roll back the Release')
        throw new Error('Unexpected relay response for rollbackRelease')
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
        throw new Error('Unexpected relay response for switchReleaseChannel')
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
            'assign the Room'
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

    /** Dashboard shape: rename and Room assignment in one call. */
    async patchDevice(
        deviceId: string,
        patch: PatchDeviceRequest
    ): Promise<Device> {
        // Validate both halves first, then move the Device before renaming
        // it: the Controller checks the Room target, so a bad roomId fails
        // before anything has changed.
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
        throw new Error('Unexpected relay response for permitJoin')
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
        this.throwIfCommandError(parsed, 'start Matter pairing')
        throw new Error('Unexpected relay response for commissionMatter')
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
        throw new Error(`Unexpected relay response for ${message.type}`)
    }

    async cancelMatterCommission(): Promise<CommissionResponse> {
        const parsed = await this.request({ type: 'cancelMatterCommission' })
        if (parsed.message.type === 'cancelMatterCommission') {
            return { ok: parsed.message.ok }
        }
        this.throwIfCommandError(parsed, 'cancel Matter pairing')
        throw new Error('Unexpected relay response for cancelMatterCommission')
    }

    private async expectDevice(
        message: ControllerRequest,
        action: string
    ): Promise<Device> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'device') return parsed.message.device
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected relay response for ${message.type}`)
    }

    private async expectRoom(
        message: ControllerRequest,
        action: string
    ): Promise<Room> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'room') return parsed.message.room
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected relay response for ${message.type}`)
    }

    private async expectOk(
        message: ControllerRequest,
        action: string
    ): Promise<void> {
        const parsed = await this.request(message)
        if (parsed.message.type === 'commandResult' && parsed.message.ok) return
        this.throwIfCommandError(parsed, action)
        throw new Error(`Unexpected relay response for ${message.type}`)
    }

    async getMembers(): Promise<HouseholdMember[]> {
        const parsed = await this.request({ type: 'listMembers' })
        if (parsed.message.type === 'members') {
            return parsed.message.members
        }
        this.throwIfCommandError(parsed, 'list members')
        throw new Error('Unexpected relay response for listMembers')
    }

    async inviteMember(email: string): Promise<HouseholdMember> {
        const parsed = await this.request({ type: 'inviteMember', email })
        if (parsed.message.type === 'member') {
            return householdMemberSchema.parse(parsed.message.member)
        }
        this.throwIfCommandError(parsed, 'invite member')
        throw new Error('Unexpected relay response for inviteMember')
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
            'list backups'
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
            'read Cloud backup'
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
        this.throwIfCommandError(parsed, 'remove member')
        throw new Error('Unexpected relay response for removeMember')
    }

    async listAccessClients(): Promise<AccessClient[]> {
        const parsed = await this.request({ type: 'listAccessClients' })
        if (parsed.message.type === 'accessClients') {
            return parsed.message.accessClients.map((client) =>
                accessClientSchema.parse(client)
            )
        }
        this.throwIfCommandError(parsed, 'list devices')
        throw new Error('Unexpected relay response for listAccessClients')
    }

    async revokeAccessClient(accessClientId: string): Promise<void> {
        const parsed = await this.request({
            type: 'revokeAccessClient',
            accessClientId,
        })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'revoke device')
        throw new Error('Unexpected relay response for revokeAccessClient')
    }

    async listAccessClientApprovals(): Promise<AccessClientApproval[]> {
        const parsed = await this.request({ type: 'listAccessClientApprovals' })
        if (parsed.message.type === 'accessClientApprovals') {
            return parsed.message.approvals.map((approval) =>
                accessClientApprovalSchema.parse(approval)
            )
        }
        this.throwIfCommandError(parsed, 'list approval requests')
        throw new Error(
            'Unexpected relay response for listAccessClientApprovals'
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
        this.throwIfCommandError(parsed, 'decide the approval request')
        throw new Error(
            'Unexpected relay response for decideAccessClientApproval'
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
        throw new Error('Unexpected relay response for approveChannelHandoff')
    }

    async revokeCurrentAccessClient(): Promise<void> {
        const parsed = await this.request({ type: 'revokeCurrent' })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'remove this Access Client')
        throw new Error('Unexpected relay response for revokeCurrent')
    }

    async leaveHome(): Promise<void> {
        const parsed = await this.request({ type: 'leaveHome' })
        if (parsed.message.type === 'commandResult' && parsed.message.ok) {
            return
        }
        this.throwIfCommandError(parsed, 'leave the Home')
        throw new Error('Unexpected relay response for leaveHome')
    }

    async listAutomations(): Promise<AutomationSummary[]> {
        return (
            await this.expect(
                { type: 'listAutomations' },
                'automations',
                'list Automations'
            )
        ).automations
    }

    async listDeviceStateFields(): Promise<DeviceStateFields[]> {
        return (
            await this.expect(
                { type: 'listDeviceStateFields' },
                'deviceStateFields',
                "read the Devices' state fields"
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
            "list the Automation's runs"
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

    /** Sends `message` and returns its reply of `type`, or throws the refusal. */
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
        throw new Error(`Unexpected relay response for ${message.type}`)
    }

    private throwIfCommandError(parsed: RelayReply, action: string): void {
        if (parsed.message.type === 'commandResult' && !parsed.message.ok) {
            // Same error shape as LAN, so callers can act on the code. The
            // reply opened under this request's keys and verified against
            // the pinned Controller key, so its refusal is signed.
            throw new SignedRefusal(
                parsed.message.error?.code ?? 'relay_error',
                parsed.message.error?.message ?? `Failed to ${action}`,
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
                'This device is not paired with this Home. Pair it again at home.'
            )
        }
        return record
    }

    private async request(message: ControllerRequest): Promise<RelayReply> {
        return (await this.exchange(message)).reply
    }

    /** Sends one request and returns its final attempt with the reply. */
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
                `${action.type} needs this device on the Home network.`
            )
        }
        let record = await this.carrier.current(await this.record())
        // A carrier can hold a send while disconnected and deliver it on
        // reconnect. A write must not happen later (ADR-0015).
        const write = !RELAY_READS.has(action.type)
        if (write && !this.carrier.isReady()) {
            throw this.carrier.notConnected()
        }

        const requestId = crypto.randomUUID()
        // The same bytes on every attempt, so a retry is the same request.
        const plaintext = utf8Encode(JSON.stringify(action))
        // The carrier can still drop before it takes the request. The
        // Controller refuses it once we stopped waiting.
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
                // The Home moved to a new Controller identity epoch; the
                // signed refusal says which. Address it from now on.
                // The projection is the usual source; this is the backstop.
                enrollment = { ...enrollment, identityEpoch: fix.identityEpoch }
                record = { keys: record.keys, enrollment }
                await this.keyStore.save(record)
                continue
            }
            if (fix?.highestCounter !== undefined) {
                // This client's counters fell behind the Controller's window.
                await counter.advancePast(fix.highestCounter)
                continue
            }
            return done()
        }
    }

    /** Emits a Command's outcome once its reply has arrived. */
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

    /**
     * Keeps a capability watch registered with the Controller. Each renewal
     * registers a new watch, under its own exported key, and names the one
     * it replaces so every tab holds one watch. A Controller that refuses
     * this Access Client (revoked or unknown) ends the watch.
     */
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
        // The Controller refused this Access Client's keys: no watch lives on,
        // and the caller reports the loss as any later request would.
        this.watches = []
        this.throwIfCommandError(sent.reply, 'watch capability changes')
    }

    /** Reads pushes until disconnected, as they arrive or once per poll. */
    private async pushLoop(): Promise<void> {
        while (this.connected) {
            const seen = this.arrivals
            await this.pollPushes()
            await this.nap(seen)
        }
    }

    /**
     * Reads the pushes of the live watches, oldest watch first and each in
     * counter order, and emits the genuine ones. Every push read is
     * acknowledged, applied or not.
     */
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
            return // the next poll retries
        }
        const read: string[] = []
        const pushesOf = (requestId: string) =>
            docs
                .flatMap((doc) => {
                    if (doc.kind !== 'push') return []
                    const sealed = sealedPushSchema.safeParse(doc.sealed)
                    if (!sealed.success) {
                        // Not a push at all: read, so it does not linger.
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
            // A push never arrived: the snapshot brings the state current.
            await this.requestCapabilitySnapshot().catch(() => {
                // The next change or reconnect catches up.
            })
        }
    }

    /**
     * Polls the carrier for the reply to one sent request. Only a reply that opens with
     * this request's keys and verifies against the pinned Controller key
     * counts. Anything else under this requestId (a reply to an earlier
     * attempt, or one the carrier forged or altered) is acknowledged and ignored.
     */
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
                    // Core answers on the path a request came in on.
                    reject(this.carrier.notConnected())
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
                } catch {
                    // retry
                }
                void this.nap(seen).then(tick)
            }
            void tick()
        })
    }
}

/**
 * A push's message as `schema` reads it, or `null` unless it is genuine and
 * newer than every push the watch has applied. Moves the watch's window on
 * success.
 */
function openGenuinePush<T>(
    watch: LiveWatch,
    sealed: SealedPush,
    schema: z.ZodType<T>
): T | null {
    const counter = sealed.header?.counter
    // A counter at or below the highest applied is a replay or arrived out
    // of order; applying it would roll the state back.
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
        // Strict: a commissioning step with anything but its enums (a
        // pairing code, passcode or Wi-Fi credential) is refused.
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

/** The reply's message, or `null` unless it is this request's and genuine. */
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

/**
 * What a signed refusal asks the client to fix before trying again: a new
 * identity epoch, or counters past the Controller's highest.
 */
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
