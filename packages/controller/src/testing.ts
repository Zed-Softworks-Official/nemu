/**
 * Deterministic fake Controllers for tests at the Controller-provider seam.
 *
 * A `FakeController` stands in for one Home's Controller. Pass
 * `fakeControllerConnectors(...controllers)` as `connectors` to a
 * `ControllerConnection` (or `ControllerProvider`) and the real LAN-then-Relay
 * selection runs against scripted reachability, credentials, Devices, Rooms,
 * events, Command results, Device and Room setup (with Membership and
 * unsupported-Controller rejections), and commissioning over LAN and Relay
 * with progress events. Nothing touches the network.
 */
import {
    type AccessClient,
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    ApiError,
    type ApplyUpdateResponse,
    type ApprovedChannelHandoff,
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
    type ChannelHandoffRequest,
    type CloudBackupStatus,
    type CloudRestoreProgress,
    type CommandResult,
    type CommissioningProgress,
    type CommissionRequest,
    type CommissionResponse,
    type ControllerRequest,
    type CreateRoomRequest,
    type Device,
    type DeviceCommand,
    type DeviceEvent,
    type DeviceStateFields,
    type HealthTrend,
    type HealthTrendPage,
    type HistoryQuery,
    type HistoryQueryRead,
    type HomeLocation,
    type HomeMeterDesignation,
    type HomeTimezone,
    type HouseholdMember,
    type IdentifyResponse,
    type LanUpdateStatus,
    LOCAL_LINK_ONLY_REQUESTS,
    type LocalBackupPiece,
    type LocalBackupRecord,
    type LocalReleaseStatus,
    MAINTENANCE_ERROR_CODE,
    type MatterWifiResponse,
    type MembershipRole,
    type PatchDeviceRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    RELAY_DISCONNECTED_ERROR_CODE,
    RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE,
    type Reading,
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
    type ServiceLogTailEndReason,
    type ServiceReport,
    type SessionResponse,
    type SessionRole,
    type StepProgress,
    type SwitchReleaseChannelResponse,
    type SystemStatus,
    serviceLogErrorCode,
    type UpdateKind,
    type UpdateStatusResponse,
    type UpdateStep,
} from '@nemu/protocol'
import {
    b64urlDecode,
    b64urlEncode,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import {
    type AccessClientKeyStore,
    type AccessClientKeys,
    type AccessClientRecord,
    accessClientKeysFromSecrets,
    createMemoryAccessClientKeyStore,
    SignedRefusal,
} from './access-client-keys.ts'
import type { BackupKey } from './backup-key.ts'
import type { ChannelHandoffGrant } from './channel-handoff.ts'
import type { ControllerConnectors } from './connection.ts'
import { FakeAutomations } from './fake-automations.ts'
import type { FakeCloud } from './fake-cloud.ts'
import type { FakePairingController } from './fake-pairing-controller.ts'
import { isAnotherControllersBackup } from './home-backups.ts'
import { FakeLinkController } from './transports/fake-local-link.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'
import type {
    ControllerTransport,
    ServiceLogTail,
    ServiceLogTailListener,
} from './transports/types.ts'

export type FakeControllerOptions = {
    controllerId: string
    name?: string
    /** Where this Controller answers `identify` on the Home network. */
    baseUrl?: string
    /** A Local link to this Controller opens. */
    lanReachable?: boolean
    relayReachable?: boolean
    /** Access Client IDs already paired to this Membership. */
    acceptedAccessClients?: string[]
    /** Access Client IDs of other Memberships; leaving never revokes these. */
    otherMembershipAccessClients?: string[]
    devices?: Device[]
    rooms?: Room[]
    /** The designated Home meter, or null when none is set. */
    homeMeter?: HomeMeterDesignation | null
    /** This Membership's role. Defaults to `member`. */
    role?: SessionRole
    /**
     * Features announced in the session. Defaults to `['automations']`;
     * `[]` acts as an older Controller.
     */
    features?: string[]
    /** Convex's Cloud backup, which Core uploads to and downloads from. */
    cloud?: FakeCloud
}

type TransportMode = 'lan' | 'relay'

/** What the client device under test reaches, whatever the Controller does. */
export type FakeClientNetwork = {
    homeNetwork: boolean
    /** Whether the device can tell if it is on the Home network. */
    homeNetworkSignal: boolean
    relay: boolean
}

/** The key fields a restore came with. */
type RestoreKeyFields = Omit<
    BeginRestoreRequest,
    'confirm' | 'previousControllerRetired'
>

export class FakeController {
    readonly controllerId: string
    name: string
    baseUrl: string
    /** A Local link to the Controller opens. */
    lanReachable: boolean
    /** The Controller answers over the Relay. */
    relayReachable: boolean
    readonly clientNetwork: FakeClientNetwork = {
        homeNetwork: true,
        homeNetworkSignal: true,
        relay: true,
    }
    devices: Device[]
    rooms: Room[]
    homeMeter: HomeMeterDesignation | null
    /** Override to script History. By default History is not scripted. */
    history: (query: HistoryQuery) => HistoryQueryRead = () => {
        throw new Error('History is not scripted on FakeController')
    }
    /** History queries received, in order, with the transport that carried them. */
    readonly historyQueries: Array<{
        query: HistoryQuery
        via: TransportMode
    }> = []
    /** False when the Controller is reached but fails to return its Devices. */
    devicesAvailable = true
    /** Set false to act as a Controller that cannot answer a Rooms request. */
    roomsAvailable = true
    /**
     * Override to script Command outcomes. By default, Core refuses a new
     * Command while an Update or a restore holds Maintenance mode and accepts
     * it otherwise.
     */
    commandResult: (command: DeviceCommand) => CommandResult = () =>
        this.releaseStatus?.maintenanceMode
            ? {
                  requestId: `request-${this.commands.length}`,
                  ok: false,
                  error: {
                      code: MAINTENANCE_ERROR_CODE,
                      message:
                          'the Home is in Maintenance mode for an Update or a restore',
                  },
              }
            : {
                  requestId: `request-${this.commands.length}`,
                  ok: true,
                  outcome: 'accepted',
              }
    /** Commands received, in order, with the transport that carried them. */
    readonly commands: Array<{ command: DeviceCommand; via: TransportMode }> =
        []
    /** Set false to act as a Membership that is no longer active. */
    membershipActive = true
    /** Set false to act as a Controller that predates Device and Room setup. */
    setupSupported = true
    /** Setup requests that reached this Controller, with their transport. */
    readonly setupRequests: Array<{ type: string; via: TransportMode }> = []
    /** Device tombstones kept for removed Devices (ADR-0017). */
    readonly removedDevices: Device[] = []
    private createdRooms = 0
    /**
     * The Access Client ID behind every request, or null for a request made
     * without keys. Never a bearer token: there are none.
     */
    readonly presentedAccessClientIds: Array<string | null> = []
    /** Set true to act as the Home's last Owner, who cannot leave. */
    lastOwner = false
    /** Transports that carried a successful `leaveHome`. */
    readonly leftVia: TransportMode[] = []
    /** Transports that carried a successful `revokeCurrent`. */
    readonly revokedVia: TransportMode[] = []
    /** Seconds Zigbee permit-join was last opened for; 0 when closed. */
    zigbeeJoinOpenFor = 0
    /** The Matter commissioning in progress on this Controller, if any. */
    matterCommissioning: CommissionRequest | null = null
    /** Wi-Fi the Controller has saved for Matter commissioning. */
    matterWifi: MatterWifiResponse = { configured: false }
    /** Commissioning requests that reached this Controller. */
    readonly commissioningRequests: Array<{
        type: string
        via: TransportMode
    }> = []
    /**
     * Audit log entries for commissioning started over Relay, as Core writes
     * them: the protocol only, never a Device identifier.
     */
    readonly relayCommissioningAudit: Array<{ protocol: 'zigbee' }> = []
    /** Household members the Controller lists. */
    members: HouseholdMember[] = []
    /** Access Clients the Controller lists. */
    accessClients: AccessClient[] = []
    /** Access Client IDs revoked through `revokeAccessClient`, in order. */
    readonly revokedAccessClients: string[] = []
    /** Access Client approval requests, pending or decided, oldest first. */
    approvals: AccessClientApproval[] = []
    /** Approval decisions that reached this Controller, in order. */
    readonly approvalDecisions: Array<{
        approvalId: string
        decision: AccessClientApprovalDecision
        via: TransportMode
    }> = []
    /** Channel handoffs this Controller paired, in order. */
    readonly channelHandoffs: Array<{
        offer: Omit<ChannelHandoffRequest, 'type'>
        accessClientId: string
        via: TransportMode
    }> = []
    /**
     * Set to a Core refusal code, such as `channel_handoff_other_account`,
     * to refuse every Channel handoff with it.
     */
    channelHandoffRefusal: string | null = null
    /** The Home's current Backup key, which only Owners get on a Local link. */
    backupKey: BackupKey = newBackupKey(1)
    /** The path each `getBackupKey` that reached this Controller came on. */
    readonly backupKeyRequests: TransportMode[] = []
    /** Rewrites the `getBackupKey` reply, to fake a Controller sending a bad one. */
    backupKeyReply: (reply: BackupKeyReply) => BackupKeyReply = (reply) => reply

    /** How many Recovery Keys `replaceRecoveryKey` made. */
    recoveryKeysIssued = 0
    /** Records of local Home backups, newest first (NEM-146). */
    localBackups: LocalBackupRecord[] = []
    /** The file a local backup saves. */
    homeBackupFile: Uint8Array = new TextEncoder().encode('NEMUHOME fake Home')
    /** The most one backup piece carries, each way. */
    backupPieceBytes = 5
    /** Restores this Controller took, with the key fields they came with. */
    readonly restores: Array<{
        key: RestoreKeyFields
        file: Uint8Array
    }> = []
    /**
     * How the last piece of a restore is answered: `started`, no answer
     * because Core stops (`unanswered`), or a refusal before anything stops.
     */
    restoreAnswer:
        | 'started'
        | 'unanswered'
        | { refuse: string; platformVersion?: string } = 'started'
    /**
     * How the Archiver finishes a restore it accepted; a `failed` outcome's
     * code and Release when set.
     */
    restoreFailure: { code: string; platformVersion?: string } | null = null
    /** The last restore's outcome, as the Archiver keeps it. */
    restoreOutcome: RestoreOutcome | null = null
    /** Convex's Cloud backup, when this Controller has a Convex link. */
    readonly cloud: FakeCloud | null
    /** Cloud backup's settings and Last backup, as Core keeps them. */
    cloudBackup: Pick<
        CloudBackupStatus,
        'enabled' | 'backupTime' | 'lastBackup' | 'lastSuccessAt'
    > = {
        enabled: false,
        backupTime: '03:30',
        lastBackup: null,
        lastSuccessAt: null,
    }
    /** Nights in a row without a successful Cloud backup; Owners see a banner at 3. */
    cloudBackupNightsWithoutSuccess = 0
    /** A Cloud backup restore before the Archiver took it; Core forgets it on restart. */
    cloudRestoreProgress: CloudRestoreProgress | null = null
    /** @internal */
    backupTransfers = {
        download: null as { id: string; offset: number } | null,
        upload: null as {
            id: string
            key: RestoreKeyFields
            previousControllerRetired: boolean
            pieces: Uint8Array[]
            bytes: number
        } | null,
        runs: 0,
    }

    /**
     * Makes the next Backup key generation, as Core does when an Owner is
     * demoted, removed or leaves, or an Owner's Access Client is revoked.
     */
    rotateBackupKey(): void {
        this.backupKey = newBackupKey(this.backupKey.generation + 1)
    }
    /** Installed Release status, or null when the Controller cannot read it. */
    releaseStatus: UpdateStatusResponse | null = null

    /** This Membership's role, reported by `getSession` over LAN and Relay. */
    role: SessionRole
    /**
     * Features announced in the session. Without `automations`, every
     * Automation, Home timezone and Home location request answers
     * `unsupported_action`, as an older Controller does.
     */
    features: string[]
    /**
     * Automations, runs, the attention summary, the Home timezone and the
     * Home location this Controller keeps (NEM-410).
     */
    readonly automations: FakeAutomations
    /** The System status Core returns, the same for every Membership. */
    systemStatus: SystemStatus = healthySystemStatus()
    /** Transports that carried a System status read. */
    readonly systemStatusRequests: TransportMode[] = []
    /** The stored Health trend Core returns, the same for every Membership. */
    healthTrend: HealthTrend = { samples: [], events: [] }
    /** The most samples one Health trend reply carries, as Core caps it. */
    healthTrendPageSize = 500
    /** Set true to act as a Controller that answers but cannot read its trend. */
    healthTrendUnreadable = false
    /** Health trend reads, with the transport and `since` each carried. */
    readonly healthTrendRequests: {
        via: TransportMode
        since: string | undefined
    }[] = []
    /** The Service log snapshot the Log reader returns, for any service. */
    serviceLog: ServiceLogSnapshot = { lines: [], truncated: false }
    /** Set false to act as a Controller whose Log reader isn't answering. */
    logReaderAvailable = true
    /**
     * What Core sends right behind a tail's snapshot, in the same batch, so
     * the client hears it before it sees the tail start.
     */
    serviceLogTailBurst: {
        lines: string[]
        end?: Exclude<ServiceLogTailEndReason, 'lanLost'>
    } = { lines: [] }
    /** Service log reads Core passed to the Log reader. */
    readonly serviceLogRequests: ({
        via: TransportMode
    } & ServiceLogRequest)[] = []
    /** Service log tails Core started. */
    readonly serviceLogTailRequests: ({
        via: TransportMode
    } & ServiceLogRequest)[] = []
    private readonly serviceLogTails = new Set<{
        transport: FakeTransport
        listener: ServiceLogTailListener
    }>()
    /** Transports that carried a session read. */
    readonly sessionRequests: TransportMode[] = []
    /** Transports that carried a Release status read. */
    readonly releaseStatusRequests: TransportMode[] = []
    /** The Release a rollback returns to. */
    previousPlatformVersion = '0.0.0'
    /**
     * Whether the Updater serves its LAN Update status (port 6369). It
     * answers while Core restarts, to a client on the Home network.
     */
    updaterServing = true
    /**
     * Set false to act as a Controller that predates Update records: Release
     * status carries no Update or result, and no LAN status endpoint answers.
     */
    reportsUpdates = true
    /**
     * Set false to act as a Controller that predates the local Release
     * status: it answers `unsupported_action`.
     */
    reportsLocalReleaseStatus = true
    /**
     * While set, a full Release status read waits for it, as Core waits for
     * the channel manifest. The local Release status does not wait.
     */
    releaseCheck: Promise<void> | null = null
    /**
     * Set false to act as a Home that can't register with the Canary Convex:
     * a switch to Canary is refused and the Home stays on its channel.
     */
    canaryConvexReachable = true
    /** Installs and rollbacks that reached this Controller. */
    readonly releaseUpdates: Array<{
        type: UpdateKind
        via: TransportMode
        /** The confirmed Release, when the client sent one. */
        platformVersion?: string
    }> = []
    /** Release channel switches that reached this Controller. */
    readonly releaseChannelSwitches: Array<{
        channel: ReleaseChannel
        via: TransportMode
    }> = []
    private reachableBeforeRestart: { lan: boolean; relay: boolean } | null =
        null
    /** Access Clients the Controller still accepts. */
    private readonly active: Set<string>
    /** Every Access Client ever paired; revoking one leaves a tombstone. */
    private readonly paired: Set<string>
    private readonly otherMembership: Set<string>
    private readonly transports = new Set<FakeTransport>()
    private issued = 0

    constructor(options: FakeControllerOptions) {
        this.controllerId = options.controllerId
        this.name = options.name ?? options.controllerId
        this.cloud = options.cloud ?? null
        this.baseUrl = options.baseUrl ?? 'http://nemu.local:6368'
        this.lanReachable = options.lanReachable ?? true
        this.relayReachable = options.relayReachable ?? true
        this.otherMembership = new Set(
            options.otherMembershipAccessClients ?? []
        )
        this.active = new Set([
            ...(options.acceptedAccessClients ?? []),
            ...this.otherMembership,
        ])
        this.paired = new Set(this.active)
        this.devices = options.devices ?? []
        this.rooms = options.rooms ?? []
        this.homeMeter = options.homeMeter ?? null
        this.role = options.role ?? 'member'
        this.features = options.features ?? ['automations']
        this.automations = new FakeAutomations({
            devices: () => this.devices,
            role: () => this.role,
            emit: (event) => this.emit(event),
        })
    }

    /** The session's Membership role; an inactive Membership is refused. */
    session(): SessionResponse {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
        return { role: this.role, features: [...this.features] }
    }

    identity(): IdentifyResponse {
        return {
            registered: true,
            controllerId: this.controllerId,
            name: this.name,
        }
    }

    accepts(accessClientId: string | null): boolean {
        return accessClientId !== null && this.active.has(accessClientId)
    }

    /** Revokes an Access Client from the Controller's side; it is tombstoned. */
    revokeAccessClient(accessClientId: string): void {
        this.active.delete(accessClientId)
    }

    /**
     * Forgets an Access Client without a tombstone, as a restored Home does
     * one paired after its backup was taken.
     */
    forgetAccessClient(accessClientId: string): void {
        this.active.delete(accessClientId)
        this.paired.delete(accessClientId)
    }

    private nextAccessClientId(): string {
        this.issued += 1
        return `${this.controllerId}-access-client-${this.issued}`
    }

    /**
     * Local pairing with Access Client keys, as a granted sealed pair request
     * would end. The fake authorizes key clients by their Access Client ID.
     */
    pairAccessClient(accessClientId?: string): {
        accessClientId: string
        membershipId: string
    } {
        const id = accessClientId ?? this.nextAccessClientId()
        this.active.add(id)
        this.paired.add(id)
        return { accessClientId: id, membershipId: 'membership' }
    }

    /** True for an Access Client ID this Controller tombstoned. */
    tombstoned(accessClientId: string | null): boolean {
        return (
            accessClientId !== null &&
            this.paired.has(accessClientId) &&
            !this.active.has(accessClientId)
        )
    }

    /**
     * `leaveHome`: ends this Membership and revokes all of its Access
     * Clients; an Owner leaving rotates the Backup key, as Core does.
     */
    leaveHome(via: TransportMode): void {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
        if (this.lastOwner) {
            throw new ApiError(
                'last_owner',
                'The last Owner cannot leave the Home',
                403
            )
        }
        for (const id of [...this.active]) {
            if (!this.otherMembership.has(id)) this.active.delete(id)
        }
        this.leftVia.push(via)
        if (this.role === 'owner') this.rotateBackupKey()
    }

    /**
     * `revokeCurrent`: revokes only the presenting Access Client; an
     * Owner's rotates the Backup key, as Core does.
     */
    revokeCurrent(accessClientId: string, via: TransportMode): void {
        this.active.delete(accessClientId)
        this.revokedVia.push(via)
        if (this.role === 'owner') this.rotateBackupKey()
    }

    /**
     * Deliver an event to every connected transport. Approval events go out
     * on the LAN WebSocket only; Relay approvers list instead.
     */
    emit(event: DeviceEvent): void {
        for (const transport of this.transports) {
            if (
                event.type === 'accessClientApproval' &&
                transport.mode !== 'lan'
            )
                continue
            transport.deliver(event)
        }
    }

    /** A Member's new Access Client asks for approval, as Core announces it. */
    requestApproval(approval: AccessClientApproval): void {
        this.approvals = [...this.approvals, structuredClone(approval)]
        this.emit({ type: 'accessClientApproval', approval })
    }

    /** Pending requests this approver may decide. */
    pendingApprovals(): AccessClientApproval[] {
        return structuredClone(
            this.approvals.filter((approval) => approval.state === 'pending')
        )
    }

    /** Approves or denies a pending request, with Core's refusals. */
    decideApproval(
        approvalId: string,
        decision: AccessClientApprovalDecision,
        via: TransportMode
    ): AccessClientApproval {
        const approval = this.approvals.find((a) => a.approvalId === approvalId)
        if (!approval) {
            throw new ApiError(
                'approval_not_found',
                'No such approval request',
                404
            )
        }
        if (approval.state !== 'pending') {
            throw new ApiError(
                'approval_not_pending',
                'This approval request was already decided',
                409
            )
        }
        approval.state = decision === 'approve' ? 'approved' : 'denied'
        this.approvalDecisions.push({ approvalId, decision, via })
        const decided = structuredClone(approval)
        this.emit({ type: 'accessClientApproval', approval: decided })
        return decided
    }

    /**
     * A Channel handoff, as Core pairs it: a new Access Client of this
     * Membership, labeled for its dashboard. The fake has no Accounts, so
     * only `channelHandoffRefusal` refuses one. @internal
     */
    approveChannelHandoff(
        offer: Omit<ChannelHandoffRequest, 'type'>,
        via: TransportMode
    ): ApprovedChannelHandoff {
        if (this.channelHandoffRefusal) {
            throw new SignedRefusal(
                this.channelHandoffRefusal,
                'The Controller refused this Channel handoff'
            )
        }
        const { accessClientId, membershipId } = this.pairAccessClient()
        this.accessClients = [
            ...this.accessClients,
            {
                id: accessClientId,
                label:
                    offer.dashboard === 'canary'
                        ? 'Canary dashboard'
                        : 'Stable dashboard',
                createdAt: new Date().toISOString(),
                lastSeenAt: null,
                userId: null,
            },
        ]
        this.channelHandoffs.push({ offer, accessClientId, via })
        return {
            controllerId: this.controllerId,
            accessClientId,
            membershipId,
            grant: 'fake.grant.signature',
            controllerEncryptionKey: b64urlEncode(new Uint8Array(32).fill(2)),
            controllerEncryptionKeySignature: 'fake-signature',
        }
    }

    /** Report Matter commissioning progress, as the Controller does. */
    commissionProgress(stage: string, message?: string): void {
        this.emit({ type: 'commissionProgress', stage, message })
    }

    /**
     * Report a Protocol-neutral commissioning step, as the Controller does:
     * over the LAN WebSocket and as a sealed push on the Relay watch.
     */
    commissioningStep(progress: CommissioningProgress): void {
        this.emit({ type: 'commissioningStep', ...progress })
    }

    /** A new Device joins the Home, ending any commissioning in progress. */
    joinDevice(device: Device): void {
        this.devices = [...this.devices, structuredClone(device)]
        this.matterCommissioning = null
        this.emit({ type: 'deviceJoined', device: structuredClone(device) })
    }

    /**
     * Apply one commissioning request with the Controller's rules: active
     * Owners and Members only, and nothing carrying a Matter pairing code or
     * Wi-Fi credentials off a Local link (ADR-0034, ADR-0044). Zigbee commissioning
     * started over Relay is audited before it starts.
     * @internal
     */
    commission<T>(
        type: ControllerRequest['type'],
        via: TransportMode,
        apply: () => T,
        startsZigbee = false
    ): T {
        this.refuseOffLocalLink(type, via)
        this.requireActiveMembership()
        if (via === 'relay' && startsZigbee) {
            this.relayCommissioningAudit.push({ protocol: 'zigbee' })
        }
        this.commissioningRequests.push({ type, via })
        return apply()
    }

    /**
     * @internal Core's one Local link rule (ADR-0044): the requests in
     * `LOCAL_LINK_ONLY_REQUESTS` run only on a Local link, which a `lan`
     * transport stands in for. Each refusal keeps the code Core sends.
     */
    refuseOffLocalLink(
        type: ControllerRequest['type'],
        via: TransportMode
    ): void {
        if (via === 'lan' || !LOCAL_LINK_ONLY_REQUESTS.has(type)) return
        if (type === 'tailServiceLog') {
            throw new SignedRefusal(
                serviceLogErrorCode.tailNeedsLan,
                'Live tail needs the Home network. Over Relay, read a Service log snapshot.'
            )
        }
        throw new ApiError(
            'unsupported_action',
            `${JSON.stringify(type)} is not available over Relay. It needs this phone on the Home network.`
        )
    }

    /** @internal */
    requireOwner(): void {
        this.requireActiveMembership()
        if (this.role !== 'owner') {
            throw new ApiError(
                'owner_required',
                'Only the home owner can do that',
                403
            )
        }
    }

    /** @internal */
    requireActiveMembership(): void {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
    }

    /**
     * Release status as Core returns it: any active Owner or Member may read
     * it; installing and rolling back stay Owner-only.
     * @internal
     */
    readRelease(via: TransportMode): UpdateStatusResponse {
        this.requireActiveMembership()
        const release = this.releaseAsRead()
        this.releaseStatusRequests.push(via)
        return release
    }

    private releaseAsRead(): UpdateStatusResponse {
        if (!this.releaseStatus) {
            throw new ApiError(
                'updater_unavailable',
                'The Updater is unavailable',
                503
            )
        }
        const release = structuredClone(this.releaseStatus)
        if (this.reportsUpdates) return release
        const { update: _update, lastUpdateResult: _result, ...older } = release
        return older
    }

    /**
     * The local Release status as Core returns it, without the newer
     * Release that only the channel manifest tells.
     * @internal
     */
    readLocalRelease(): LocalReleaseStatus {
        if (!this.reportsLocalReleaseStatus) {
            throw new ApiError(
                'unsupported_action',
                'This Controller does not support "localReleaseStatus". Update the Controller.'
            )
        }
        this.requireActiveMembership()
        const {
            newerReleaseAvailable: _newer,
            availableRelease: _available,
            ...local
        } = this.releaseAsRead()
        return local
    }

    /**
     * Starts an install or rollback as Core does: Owners only. The Home
     * enters maintenance and answers; it restarts on `restart()`.
     * @internal
     */
    startReleaseUpdate({
        type,
        via,
        platformVersion,
    }: {
        type: UpdateKind
        via: TransportMode
        platformVersion?: string
    }): ApplyUpdateResponse {
        this.requireOwner()
        const release = this.requireReleaseStatus()
        const available = release.availableRelease?.platformVersion
        if (platformVersion !== undefined && platformVersion !== available) {
            throw new ApiError(
                'release_changed',
                'A different Release is available now. Check it before installing.',
                409
            )
        }
        this.releaseUpdates.push({ type, via, platformVersion })
        release.maintenanceMode = true
        const steps = FAKE_UPDATE_STEPS[type]
        release.update = {
            kind: type,
            steps,
            step: steps[0],
            stepProgress: { done: 0, total: 0 },
            stuck: false,
            targetPlatformVersion:
                type === 'install'
                    ? (available ?? 'unknown')
                    : this.previousPlatformVersion,
            previousPlatformVersion: release.platformVersion,
        }
        return { started: true }
    }

    /** Owners only, as in Core. @internal */
    switchReleaseChannel({
        channel,
        via,
    }: {
        channel: ReleaseChannel
        via: TransportMode
    }): SwitchReleaseChannelResponse {
        this.requireOwner()
        const release = this.requireReleaseStatus()
        if (channel === 'canary' && !this.canaryConvexReachable) {
            throw new ApiError(
                'canary_registration_failed',
                CANARY_REGISTRATION_FAILED,
                503
            )
        }
        release.channel = channel
        this.releaseChannelSwitches.push({ channel, via })
        return { channel, installed: false }
    }

    advanceUpdate(step: UpdateStep, stepProgress: StepProgress): void {
        const { update } = this.requireReleaseStatus()
        if (!update) throw new Error('No Update is running')
        update.step = step
        update.stepProgress = stepProgress
    }

    /** @internal */
    readLanUpdateStatus(): LanUpdateStatus {
        if (
            !this.clientNetwork.homeNetwork ||
            !this.updaterServing ||
            !this.reportsUpdates
        ) {
            throw new ApiError('network_error', 'Network Error')
        }
        const update = this.releaseStatus?.update
        return update
            ? {
                  updating: true,
                  kind: update.kind,
                  step: update.step,
                  stepProgress: { ...update.stepProgress },
              }
            : { updating: false, kind: null, step: null, stepProgress: null }
    }

    /** @internal Convex's Cloud backup, which this fake needs a `cloud` for. */
    requireCloud(): FakeCloud {
        if (!this.cloud) {
            throw new ApiError('cloud_unavailable', 'No Convex link', 503)
        }
        return this.cloud
    }

    /** @internal What `getCloudBackupStatus` answers. */
    cloudBackupStatus(): CloudBackupStatus {
        return {
            ...structuredClone(this.cloudBackup),
            timezone: null,
            nextBackupAt: null,
            running: false,
            nightsWithoutSuccess: this.cloudBackupNightsWithoutSuccess,
            banner: this.cloudBackupNightsWithoutSuccess >= 3,
            cloud: this.cloud?.status(this.controllerId) ?? null,
        }
    }

    /**
     * The Controller restarts: nothing answers over LAN or Relay, and Core's
     * Local links close as it stops.
     */
    restart(): void {
        this.reachableBeforeRestart ??= {
            lan: this.lanReachable,
            relay: this.relayReachable,
        }
        this.goOffline()
        for (const transport of this.transports) {
            if (transport.mode === 'lan') transport.close()
        }
    }

    /** The Controller is back, on the transports it answered before. */
    finishRestart(): void {
        if (!this.reachableBeforeRestart) return
        this.cloudRestoreProgress = null
        this.lanReachable = this.reachableBeforeRestart.lan
        this.relayReachable = this.reachableBeforeRestart.relay
        this.reachableBeforeRestart = null
    }

    /**
     * Ends the update. A failed install returns to the Release it replaced,
     * which stays available, as on a Home whose health gate failed.
     */
    finishReleaseUpdate(
        outcome: 'installed' | 'rolledBack' | 'notApplied' | 'rollbackStuck'
    ): void {
        const release = this.requireReleaseStatus()
        const type = this.releaseUpdates.at(-1)?.type
        if (outcome === 'installed') {
            this.previousPlatformVersion = release.platformVersion
            release.platformVersion =
                release.availableRelease?.platformVersion ?? 'unknown'
            release.newerReleaseAvailable = false
            release.availableRelease = null
        }
        if (outcome === 'rolledBack' && type === 'rollback') {
            release.platformVersion = this.previousPlatformVersion
        }
        if (outcome !== 'notApplied') release.rollbackSnapshotAvailable = true
        release.update =
            outcome === 'rollbackStuck'
                ? {
                      kind: 'rollback',
                      steps: FAKE_UPDATE_STEPS.rollback,
                      step: 'rollingBack',
                      stepProgress: { done: 0, total: 0 },
                      stuck: true,
                  }
                : undefined
        if (outcome === 'installed') {
            release.lastUpdateResult = {
                outcome,
                platformVersion: release.platformVersion,
            }
        }
        if (outcome === 'rolledBack') {
            release.lastUpdateResult = {
                outcome,
                reason:
                    type === 'rollback'
                        ? 'ownerRequested'
                        : 'healthCheckFailed',
            }
        }
        release.rollbackStuck = outcome === 'rollbackStuck'
        release.maintenanceMode = outcome === 'rollbackStuck'
        this.finishRestart()
    }

    private requireReleaseStatus(): UpdateStatusResponse {
        if (!this.releaseStatus) {
            throw new ApiError(
                'updater_unavailable',
                'The Updater is unavailable',
                503
            )
        }
        return this.releaseStatus
    }

    /**
     * The System status Core would return: the same for an Owner and a Member.
     * @internal
     */
    readSystemStatus(via: TransportMode): SystemStatus {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
        this.systemStatusRequests.push(via)
        return structuredClone(this.systemStatus)
    }

    /**
     * The Health trend Core would return: only points newer than `since`.
     * @internal
     */
    readHealthTrend(via: TransportMode, since?: string): HealthTrendPage {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
        if (this.healthTrendUnreadable) {
            // As each transport reports it: an HTTP 500 over LAN, a signed
            // refusal with no HTTP status over Relay.
            const [code, message] = ['internal', 'health trend query failed']
            throw via === 'relay'
                ? new SignedRefusal(code, message)
                : new ApiError(code, message, 500)
        }
        this.healthTrendRequests.push({ via, since })
        const newer = ({ at }: { at: string }) =>
            since === undefined || Date.parse(at) > Date.parse(since)
        const samples = this.healthTrend.samples.filter(newer)
        const more = samples.length > this.healthTrendPageSize
        const page = samples.slice(0, this.healthTrendPageSize)
        const last = page.at(-1)?.at
        const upToLast = ({ at }: { at: string }) =>
            !more || last === undefined || Date.parse(at) <= Date.parse(last)
        return structuredClone({
            samples: page,
            events: this.healthTrend.events.filter(newer).filter(upToLast),
            more,
        })
    }

    /**
     * The Service log snapshot Core would return: Owners only, and refused
     * when the Log reader isn't answering.
     * @internal
     */
    readServiceLog(
        via: TransportMode,
        request: ServiceLogRequest
    ): ServiceLogSnapshot {
        this.refuseServiceLog(via)
        this.serviceLogRequests.push({ via, ...request })
        return structuredClone(this.serviceLog)
    }

    /**
     * A tail on `transport`, as Core runs one on the LAN WebSocket: Owners
     * only, and at most four on the Controller.
     * @internal
     */
    startServiceLogTail(
        transport: FakeTransport,
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): ServiceLogTail {
        this.refuseOffLocalLink('tailServiceLog', transport.mode)
        this.refuseServiceLog(transport.mode)
        if (this.serviceLogTails.size >= 4) {
            throw new ApiError(
                serviceLogErrorCode.tailLimitReached,
                '4 Service logs are already live on this Controller. Close one first.'
            )
        }
        this.serviceLogTailRequests.push({ via: transport.mode, ...request })
        const tail = { transport, listener }
        this.serviceLogTails.add(tail)
        for (const line of this.serviceLogTailBurst.lines) listener.onLine(line)
        const { end } = this.serviceLogTailBurst
        if (end !== undefined) {
            this.serviceLogTails.delete(tail)
            listener.onEnd(end)
        }
        return {
            snapshot: structuredClone(this.serviceLog),
            close: () => {
                if (this.serviceLogTails.delete(tail)) listener.onEnd('closed')
            },
        }
    }

    /** Appends `line` to every Service log being tailed. */
    appendServiceLog(line: string): void {
        for (const { listener } of this.serviceLogTails) listener.onLine(line)
    }

    /**
     * Core ends every running tail: after 30 minutes without a message from
     * its client (`idle`), or because the service's log ended (`closed`).
     */
    endServiceLogTailsFromCore(
        reason: Exclude<ServiceLogTailEndReason, 'lanLost'>
    ): void {
        for (const tail of this.serviceLogTails) {
            this.serviceLogTails.delete(tail)
            tail.listener.onEnd(reason)
        }
    }

    /** @internal Ends the tails `transport` carries. */
    endServiceLogTails(
        transport: FakeTransport,
        reason: ServiceLogTailEndReason
    ): void {
        for (const tail of this.serviceLogTails) {
            if (tail.transport !== transport) continue
            this.serviceLogTails.delete(tail)
            tail.listener.onEnd(reason)
        }
    }

    private refuseServiceLog(via: TransportMode): void {
        this.requireActiveMembership()
        const refuse = (code: string, message: string, status: number) =>
            via === 'relay'
                ? new SignedRefusal(code, message)
                : new ApiError(code, message, status)
        if (this.role !== 'owner') {
            throw refuse(
                serviceLogErrorCode.ownerRequired,
                'Only the home owner can do that',
                403
            )
        }
        if (!this.logReaderAvailable) {
            throw refuse(
                serviceLogErrorCode.logReaderUnavailable,
                "The Log reader is not answering, so Service logs can't be read.",
                503
            )
        }
    }

    /** Replace Devices and tell clients to refetch inventory. */
    setDevices(devices: Device[]): void {
        this.devices = devices
        this.emit({ type: 'resync' })
    }

    /**
     * Apply one setup request with the Controller's rules: active Owners and
     * Members only, the same outcome over LAN and Relay.
     * @internal
     */
    setup<T>(type: string, via: TransportMode, apply: () => T): T {
        if (!this.setupSupported) {
            throw new ApiError(
                'unsupported_action',
                `This Controller does not support ${JSON.stringify(type)}. Update the Controller.`
            )
        }
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
        this.setupRequests.push({ type, via })
        return apply()
    }

    /** @internal */
    renameDevice({ deviceId, name }: RenameDeviceRequest): Device {
        const device = this.requireDevice(deviceId)
        device.name = requireName(name)
        return structuredClone(device)
    }

    /** @internal */
    assignRoom({ deviceId, componentId, roomId }: AssignRoomRequest): Device {
        const device = this.requireDevice(deviceId)
        if (roomId !== null) this.requireRoom(roomId)
        if (componentId === undefined) {
            device.roomId = roomId
        } else {
            const rooms = { ...device.componentRooms }
            if (roomId === null) delete rooms[componentId]
            else rooms[componentId] = roomId
            device.componentRooms =
                Object.keys(rooms).length > 0 ? rooms : undefined
        }
        return structuredClone(device)
    }

    /** @internal */
    removeDevice(deviceId: string): void {
        const device = this.requireDevice(deviceId)
        this.devices = this.devices.filter((other) => other !== device)
        this.removedDevices.push(device)
    }

    /** @internal */
    createRoom({ name, sortOrder }: CreateRoomRequest): Room {
        this.createdRooms += 1
        const room = {
            id: `room-${this.createdRooms}`,
            name: requireName(name),
            sortOrder: sortOrder ?? 0,
        }
        this.rooms.push(room)
        return structuredClone(room)
    }

    /** @internal */
    updateRoom(roomId: string, patch: PatchRoomRequest): Room {
        const room = this.requireRoom(roomId)
        if (patch.name !== undefined) room.name = requireName(patch.name)
        if (patch.sortOrder !== undefined) room.sortOrder = patch.sortOrder
        return structuredClone(room)
    }

    /** Room deletions this Controller carried out, in order. */
    readonly deletedRooms: Array<{
        roomId: string
        destinationRoomId: string | null
        via: TransportMode
    }> = []

    /** Audit log entries for Room deletions, with Core's detail. */
    readonly roomDeletionAudit: Array<{
        roomId: string
        roomName: string
        destinationRoomId: string | null
        devicesMoved: number
        componentsMoved: number
    }> = []

    /**
     * @internal Like Core: moves every Device in the Room, and every
     * Component explicitly assigned to it, to the destination, then deletes
     * the Room. A Component moving to No Room loses its explicit
     * assignment. An invalid destination changes nothing.
     */
    deleteRoom(
        roomId: string,
        destinationRoomId: string | null,
        via: TransportMode
    ): void {
        if (destinationRoomId === roomId) {
            throw new ApiError(
                'invalid_destination',
                "Choose another Room, or No Room, for this Room's Devices",
                400
            )
        }
        const room = this.requireRoom(roomId)
        if (
            destinationRoomId !== null &&
            !this.rooms.some((other) => other.id === destinationRoomId)
        ) {
            throw new ApiError(
                'destination_not_found',
                'The destination Room no longer exists',
                404
            )
        }
        let devicesMoved = 0
        let componentsMoved = 0
        for (const device of this.devices) {
            if (device.roomId === roomId) {
                device.roomId = destinationRoomId
                devicesMoved += 1
            }
            const rooms = { ...device.componentRooms }
            for (const [componentId, assigned] of Object.entries(rooms)) {
                if (assigned !== roomId) continue
                componentsMoved += 1
                if (destinationRoomId === null) delete rooms[componentId]
                else rooms[componentId] = destinationRoomId
            }
            device.componentRooms =
                Object.keys(rooms).length > 0 ? rooms : undefined
        }
        this.rooms = this.rooms.filter((other) => other !== room)
        this.deletedRooms.push({ roomId, destinationRoomId, via })
        this.roomDeletionAudit.push({
            roomId,
            roomName: room.name,
            destinationRoomId,
            devicesMoved,
            componentsMoved,
        })
    }

    private requireDevice(deviceId: string): Device {
        const device = this.devices.find((d) => d.id === deviceId)
        if (!device) {
            throw new ApiError('device_not_found', 'Device not found', 404)
        }
        return device
    }

    private requireRoom(roomId: string): Room {
        const room = this.rooms.find((r) => r.id === roomId)
        if (!room) throw new ApiError('room_not_found', 'Room not found', 404)
        return room
    }

    /** The Home network drops: the Local link closes, and Relay still answers. */
    loseLan(): void {
        this.lanReachable = false
        for (const transport of this.transports) {
            if (transport.mode === 'lan') transport.fail()
        }
    }

    /** Disconnect live transports, as if the network dropped. */
    goOffline(): void {
        this.lanReachable = false
        this.relayReachable = false
        for (const transport of this.transports) transport.fail()
    }

    connectedTransports(): FakeTransport[] {
        return [...this.transports]
    }

    createTransport(
        mode: TransportMode,
        accessClientId: string | null
    ): FakeTransport {
        return new FakeTransport(this, mode, accessClientId)
    }

    /** @internal */
    track(transport: FakeTransport, connected: boolean): void {
        if (connected) this.transports.add(transport)
        else this.transports.delete(transport)
    }
}

export class FakeTransport implements ControllerTransport {
    readonly mode: TransportMode
    private readonly controller: FakeController
    /** The Access Client this transport acts for, or null without keys. */
    readonly accessClientId: string | null
    private readonly listeners = new Set<(event: DeviceEvent) => void>()
    private readonly closedListeners = new Set<() => void>()
    private failed = false

    constructor(
        controller: FakeController,
        mode: TransportMode,
        accessClientId: string | null
    ) {
        this.controller = controller
        this.mode = mode
        this.accessClientId = accessClientId
    }

    async connect(): Promise<void> {
        if (this.mode === 'relay' && !this.controller.clientNetwork.relay) {
            throw new ApiError(
                RELAY_DISCONNECTED_ERROR_CODE,
                'Not connected to the Relay'
            )
        }
        if (!this.reachable()) {
            throw new ApiError('network_error', 'Network Error')
        }
        this.failed = false
        // A Local link's first watch is answered, or refused, by the
        // Controller, as the envelope client's is.
        if (this.mode === 'lan') this.authorize()
        this.controller.track(this, true)
    }

    disconnect(): void {
        this.controller.track(this, false)
        this.controller.endServiceLogTails(this, 'lanLost')
    }

    deliver(event: DeviceEvent): void {
        for (const listener of this.listeners) listener(event)
    }

    fail(): void {
        this.failed = true
        this.controller.endServiceLogTails(this, 'lanLost')
    }

    /** Core went away, so the link fails and says it closed. */
    close(): void {
        this.fail()
        for (const listener of [...this.closedListeners]) listener()
    }

    onClosed(cb: () => void): () => void {
        this.closedListeners.add(cb)
        return () => {
            this.closedListeners.delete(cb)
        }
    }

    async getDevices(): Promise<Device[]> {
        this.authorize()
        if (!this.controller.devicesAvailable) {
            throw new Error('Relay command timed out')
        }
        return structuredClone(this.controller.devices)
    }

    async getRooms(): Promise<Room[]> {
        this.authorize()
        if (!this.controller.roomsAvailable) {
            throw new Error('Relay command timed out')
        }
        return structuredClone(this.controller.rooms)
    }

    async sendCommand(command: DeviceCommand): Promise<CommandResult> {
        this.authorize()
        this.controller.commands.push({ command, via: this.mode })
        return this.controller.commandResult(command)
    }

    async renameDevice(request: RenameDeviceRequest): Promise<Device> {
        return this.setup('renameDevice', () =>
            this.controller.renameDevice(request)
        )
    }

    async assignRoom(request: AssignRoomRequest): Promise<Device> {
        return this.setup('assignRoom', () =>
            this.controller.assignRoom(request)
        )
    }

    async removeDevice(deviceId: string): Promise<void> {
        this.setup('removeDevice', () => this.controller.removeDevice(deviceId))
    }

    async forgetDevice(deviceId: string): Promise<void> {
        await this.removeDevice(deviceId)
    }

    async patchDevice(
        deviceId: string,
        patch: PatchDeviceRequest
    ): Promise<Device> {
        // As on the Controller: the Room is checked before the rename.
        let device: Device | undefined
        if (patch.roomId !== undefined) {
            device = await this.assignRoom({ deviceId, roomId: patch.roomId })
        }
        if (patch.name !== undefined) {
            device = await this.renameDevice({ deviceId, name: patch.name })
        }
        if (!device) throw new ApiError('empty_patch', 'Nothing to change')
        return device
    }

    async createRoom(request: CreateRoomRequest): Promise<Room> {
        return this.setup('createRoom', () =>
            this.controller.createRoom(request)
        )
    }

    async renameRoom({ roomId, name }: RenameRoomRequest): Promise<Room> {
        return this.setup('updateRoom', () =>
            this.controller.updateRoom(roomId, { name })
        )
    }

    async patchRoom(roomId: string, patch: PatchRoomRequest): Promise<Room> {
        return this.setup('updateRoom', () =>
            this.controller.updateRoom(roomId, patch)
        )
    }

    async deleteRoom(
        roomId: string,
        destinationRoomId: string | null
    ): Promise<void> {
        this.setup('deleteRoom', () =>
            this.controller.deleteRoom(roomId, destinationRoomId, this.mode)
        )
    }

    async permitJoin(seconds: number): Promise<PermitJoinResponse> {
        return this.commission(
            'permitJoin',
            () => {
                this.controller.zigbeeJoinOpenFor = seconds
                return { ok: true, seconds }
            },
            seconds > 0
        )
    }

    async commissionMatter(
        request: CommissionRequest
    ): Promise<CommissionResponse> {
        return this.commission('commissionMatter', () => {
            this.controller.matterCommissioning = structuredClone(request)
            return { ok: true }
        })
    }

    async cancelMatterCommission(): Promise<CommissionResponse> {
        return this.commission('cancelMatterCommission', () => {
            this.controller.matterCommissioning = null
            return { ok: true }
        })
    }

    async getBackupKey(): Promise<BackupKeyReply> {
        this.authorize()
        this.controller.backupKeyRequests.push(this.mode)
        this.controller.requireOwner()
        const { generation, privateKey } = this.controller.backupKey
        return this.controller.backupKeyReply({
            type: 'backupKey',
            generation,
            publicKey: b64urlEncode(x25519PublicKey(privateKey)),
            privateKey: b64urlEncode(privateKey),
        })
    }

    async listBackups(): Promise<BackupList> {
        this.ownerRequest('listBackups')
        return {
            keyGeneration: this.controller.backupKey.generation,
            localBackups: structuredClone(this.controller.localBackups),
        }
    }

    async deleteLocalBackup(backupId: string): Promise<void> {
        this.ownerRequest('deleteLocalBackup')
        const before = this.controller.localBackups.length
        this.controller.localBackups = this.controller.localBackups.filter(
            (backup) => backup.id !== backupId
        )
        if (this.controller.localBackups.length === before) {
            throw new SignedRefusal('backup_not_found', 'No such backup')
        }
    }

    async saveLocalBackup(): Promise<{ downloadId: string }> {
        this.ownerRequest('saveLocalBackup')
        const downloadId = crypto.randomUUID()
        this.controller.backupTransfers.download = { id: downloadId, offset: 0 }
        return { downloadId }
    }

    async readLocalBackup(
        downloadId: string,
        offset: number
    ): Promise<LocalBackupPiece> {
        this.ownerRequest('readLocalBackup')
        const controller = this.controller
        const download = controller.backupTransfers.download
        if (download?.id !== downloadId) {
            throw new SignedRefusal('backup_not_found', 'No such backup')
        }
        if (offset !== download.offset) {
            throw new SignedRefusal('backup_offset_mismatch', 'Wrong offset')
        }
        const file = controller.homeBackupFile
        const end = Math.min(offset + controller.backupPieceBytes, file.length)
        download.offset = end
        const done = end === file.length
        let backup: LocalBackupRecord | undefined
        if (done) {
            controller.backupTransfers.download = null
            backup = {
                id: crypto.randomUUID(),
                createdAt: new Date().toISOString(),
                savedBy: { userId: 'user_owner', email: 'owner@example.com' },
                bytes: file.length,
                platformVersion: '0.4.0',
                keyGeneration: controller.backupKey.generation,
            }
            controller.localBackups.unshift(backup)
        }
        return {
            downloadId,
            offset,
            data: b64urlEncode(file.subarray(offset, end)),
            done,
            ...(backup ? { backup: structuredClone(backup) } : {}),
        }
    }

    async beginRestore(request: BeginRestoreRequest): Promise<RestoreUpload> {
        this.ownerRequest('beginRestore')
        if (!request.confirm) {
            throw new SignedRefusal('confirmation_required', 'Confirm first')
        }
        const { confirm: _, previousControllerRetired, ...key } = request
        const id = crypto.randomUUID()
        this.controller.backupTransfers.upload = {
            id,
            key,
            previousControllerRetired: previousControllerRetired === true,
            pieces: [],
            bytes: 0,
        }
        return { uploadId: id, pieceBytes: this.controller.backupPieceBytes }
    }

    async uploadRestorePiece(piece: RestorePiece): Promise<RestorePieceAnswer> {
        this.ownerRequest('uploadRestorePiece')
        const controller = this.controller
        const upload = controller.backupTransfers.upload
        if (upload?.id !== piece.uploadId) {
            throw new SignedRefusal('restore_upload_not_found', 'Start again')
        }
        const data = b64urlDecode(piece.data)
        if (!data || data.length > controller.backupPieceBytes) {
            throw new SignedRefusal('invalid_restore_piece', 'Bad piece')
        }
        if (piece.offset !== upload.bytes) {
            throw new SignedRefusal('restore_offset_mismatch', 'Wrong offset')
        }
        upload.pieces.push(data)
        upload.bytes += data.length
        if (!piece.last) return { state: 'received', received: upload.bytes }
        controller.backupTransfers.upload = null
        const file = new Uint8Array(upload.bytes)
        let at = 0
        for (const part of upload.pieces) {
            file.set(part, at)
            at += part.length
        }
        // Core refuses another Controller's backup once its header arrives,
        // unless the Owner confirmed that Controller is retired (NEM-147).
        if (
            !upload.previousControllerRetired &&
            isAnotherControllersBackup(file, controller.controllerId)
        ) {
            throw new SignedRefusal(
                RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE,
                'Confirm the other Controller is retired'
            )
        }
        this.acceptRestore(upload.key, file)
        if (controller.restoreAnswer === 'unanswered') {
            throw new ApiError('network_error', 'Network Error')
        }
        return { state: 'started' }
    }

    /**
     * The Archiver takes a file to restore: it records the restore and its
     * outcome and Core stops, or it refuses before anything stops.
     */
    private acceptRestore(key: RestoreKeyFields, file: Uint8Array): void {
        const controller = this.controller
        const answer = controller.restoreAnswer
        const startedAt = ++controller.backupTransfers.runs
        const failure =
            typeof answer === 'object'
                ? {
                      code: answer.refuse,
                      platformVersion: answer.platformVersion,
                  }
                : controller.restoreFailure
        controller.restoreOutcome = failure
            ? {
                  state: 'failed',
                  startedAt,
                  finishedAt: startedAt,
                  code: failure.code,
                  message: failure.code,
                  ...(failure.platformVersion
                      ? { platformVersion: failure.platformVersion }
                      : {}),
              }
            : {
                  state: 'restored',
                  startedAt,
                  finishedAt: startedAt,
                  platformVersion: '0.4.0',
                  migrated: false,
              }
        if (typeof answer === 'object') {
            throw new SignedRefusal(
                answer.refuse,
                answer.refuse,
                undefined,
                answer.platformVersion
                    ? { platformVersion: answer.platformVersion }
                    : undefined
            )
        }
        controller.restores.push({ key, file })
        // Core stops once the Archiver accepts the file.
        controller.restart()
    }

    async getCloudBackupStatus(): Promise<CloudBackupStatus> {
        this.ownerRequest('getCloudBackupStatus')
        return this.controller.cloudBackupStatus()
    }

    async setCloudBackup(on: boolean): Promise<CloudBackupStatus> {
        this.ownerRequest('setCloudBackup')
        this.controller
            .requireCloud()
            .setOptIn(this.controller.controllerId, on)
        this.controller.cloudBackup.enabled = on
        return this.controller.cloudBackupStatus()
    }

    async setCloudBackupTime(time: string): Promise<CloudBackupStatus> {
        this.ownerRequest('setCloudBackupTime')
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
            throw new SignedRefusal('invalid_backup_time', 'Use HH:MM')
        }
        this.controller.cloudBackup.backupTime = time
        return this.controller.cloudBackupStatus()
    }

    /** Takes the Cloud backup at once, where Core runs it in the background. */
    async backUpNow(): Promise<CloudBackupStatus> {
        this.ownerRequest('backUpNow')
        const controller = this.controller
        if (!controller.cloudBackup.enabled) {
            throw new SignedRefusal('cloud_backup_off', 'Turn it on first')
        }
        controller
            .requireCloud()
            .store(
                controller.controllerId,
                controller.homeBackupFile,
                controller.backupKey.generation
            )
        const at = new Date().toISOString()
        controller.cloudBackup.lastBackup = { state: 'succeeded', at }
        controller.cloudBackup.lastSuccessAt = at
        controller.cloudBackupNightsWithoutSuccess = 0
        return controller.cloudBackupStatus()
    }

    async restoreCloudBackup(
        request: RestoreCloudBackupRequest
    ): Promise<CloudRestoreProgress | null> {
        this.ownerRequest('restoreCloudBackup')
        if (!request.confirm) {
            throw new SignedRefusal('confirmation_required', 'Confirm first')
        }
        const {
            confirm: _,
            downloadUrl,
            previousControllerRetired,
            ...key
        } = request
        const controller = this.controller
        const download = controller
            .requireCloud()
            .redeem(downloadUrl, controller.controllerId)
        if ('code' in download) {
            controller.cloudRestoreProgress = {
                state: 'failed',
                code: download.code,
                message: download.code,
            }
        } else {
            controller.cloudRestoreProgress = {
                state: 'downloading',
                received: 0,
            }
            // Core answers once the download starts, then hands it over.
            setTimeout(() => {
                try {
                    // Core refuses another Controller's backup once its
                    // header arrives, unless that one is retired (NEM-147).
                    if (
                        !previousControllerRetired &&
                        isAnotherControllersBackup(
                            download.file,
                            controller.controllerId
                        )
                    ) {
                        throw new SignedRefusal(
                            RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE,
                            'Confirm the other Controller is retired'
                        )
                    }
                    this.acceptRestore(key, download.file)
                } catch (error) {
                    const code = (error as SignedRefusal).code
                    controller.cloudRestoreProgress = {
                        state: 'failed',
                        code,
                        message: code,
                    }
                }
            }, 0)
        }
        return { state: 'downloading', received: 0 }
    }

    async getCloudRestoreProgress(): Promise<CloudRestoreProgress | null> {
        this.ownerRequest('getCloudRestoreProgress')
        return structuredClone(this.controller.cloudRestoreProgress)
    }

    async getRestoreOutcome(): Promise<RestoreOutcome | null> {
        this.ownerRequest('getRestoreOutcome')
        return structuredClone(this.controller.restoreOutcome)
    }

    private ownerRequest(type: ControllerRequest['type']): void {
        this.authorize()
        this.controller.refuseOffLocalLink(type, this.mode)
        this.controller.requireOwner()
    }

    /** Reading saved Wi-Fi is not a commissioning step, so it isn't recorded. */
    async getMatterWifi(): Promise<MatterWifiResponse> {
        this.authorize()
        this.controller.refuseOffLocalLink('getMatterWifi', this.mode)
        this.controller.requireActiveMembership()
        return structuredClone(this.controller.matterWifi)
    }

    async saveMatterWifi(
        request: SaveMatterWifiRequest
    ): Promise<MatterWifiResponse> {
        return this.commission('saveMatterWifi', () => {
            this.controller.matterWifi = {
                configured: true,
                networkName: request.wifiSsid.trim(),
            }
            return structuredClone(this.controller.matterWifi)
        })
    }

    private commission<T>(
        type: ControllerRequest['type'],
        apply: () => T,
        startsZigbee = false
    ): T {
        this.authorize()
        return this.controller.commission(type, this.mode, apply, startsZigbee)
    }

    private setup<T>(type: string, apply: () => T): T {
        this.authorize()
        return this.controller.setup(type, this.mode, apply)
    }

    async listAutomations(): Promise<AutomationSummary[]> {
        return this.automation('listAutomations', (a) => a.list())
    }

    async listDeviceStateFields(): Promise<DeviceStateFields[]> {
        return this.automation('listDeviceStateFields', (a) =>
            a.deviceStateFields()
        )
    }

    async getAutomation(automationId: string): Promise<Automation> {
        return this.automation('getAutomation', (a) => a.get(automationId))
    }

    async createAutomation(automation: AutomationInput): Promise<Automation> {
        return this.automation('createAutomation', (a) => a.create(automation))
    }

    async updateAutomation(
        automationId: string,
        automation: AutomationInput
    ): Promise<Automation> {
        return this.automation('updateAutomation', (a) =>
            a.update(automationId, automation)
        )
    }

    async deleteAutomation(automationId: string): Promise<void> {
        this.automation('deleteAutomation', (a) => a.delete(automationId))
    }

    async setAutomationEnabled(
        automationId: string,
        enabled: boolean
    ): Promise<Automation> {
        return this.automation('setAutomationEnabled', (a) =>
            a.setEnabled(automationId, enabled)
        )
    }

    async runAutomationNow(automationId: string): Promise<AutomationRun> {
        return this.automation('runAutomationNow', (a) =>
            a.runNow(automationId)
        )
    }

    async listAutomationRuns(
        automationId: string,
        page?: { cursor?: string; limit?: number }
    ): Promise<AutomationRunsPage> {
        return this.automation('listAutomationRuns', (a) =>
            a.listRuns(automationId, page)
        )
    }

    async getAutomationAttention(): Promise<AutomationAttention> {
        return this.automation('getAutomationAttention', (a) => a.attention())
    }

    async getHomeTimezone(): Promise<HomeTimezone> {
        return this.automation('getHomeTimezone', (a) => a.homeTimezone())
    }

    async setHomeTimezone(timezone: string): Promise<HomeTimezone> {
        return this.automation('setHomeTimezone', (a) =>
            a.setTimezone(timezone)
        )
    }

    async getHomeLocation(): Promise<HomeLocation | null> {
        return this.automation('getHomeLocation', (a) =>
            a.location ? { ...a.location } : null
        )
    }

    async setHomeLocation(location: HomeLocation): Promise<HomeLocation> {
        return this.automation('setHomeLocation', (a) =>
            a.setLocation(location)
        )
    }

    async clearHomeLocation(): Promise<void> {
        this.automation('clearHomeLocation', (a) => a.clearLocation())
    }

    /**
     * As Core answers an Automation, Home timezone or Home location request:
     * `unsupported_action` from a Controller without the feature.
     */
    private automation<T>(type: string, apply: (a: FakeAutomations) => T): T {
        this.authorize()
        if (!this.controller.features.includes('automations')) {
            throw new SignedRefusal(
                'unsupported_action',
                `This Controller does not support ${JSON.stringify(type)}. Update the Controller.`
            )
        }
        this.controller.requireActiveMembership()
        this.controller.automations.requests.push({ type, via: this.mode })
        return apply(this.controller.automations)
    }

    async getSession(): Promise<SessionResponse> {
        this.authorize()
        this.controller.sessionRequests.push(this.mode)
        return this.controller.session()
    }

    async revokeCurrentAccessClient(): Promise<void> {
        this.authorize()
        this.controller.revokeCurrent(this.accessClientId ?? '', this.mode)
    }

    async leaveHome(): Promise<void> {
        this.authorize()
        this.controller.leaveHome(this.mode)
    }

    async queryHistory(query: HistoryQuery): Promise<HistoryQueryRead> {
        this.authorize()
        this.controller.historyQueries.push({ query, via: this.mode })
        return structuredClone(this.controller.history(query))
    }

    async getHomeMeterDesignation(): Promise<HomeMeterDesignation | null> {
        this.authorize()
        return structuredClone(this.controller.homeMeter)
    }

    async getSystemStatus(): Promise<SystemStatus> {
        this.authorize()
        return this.controller.readSystemStatus(this.mode)
    }

    async getHealthTrend(since?: string): Promise<HealthTrendPage> {
        this.authorize()
        return this.controller.readHealthTrend(this.mode, since)
    }

    async getServiceLog(
        request: ServiceLogRequest
    ): Promise<ServiceLogSnapshot> {
        this.authorize()
        return this.controller.readServiceLog(this.mode, request)
    }

    async tailServiceLog(
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): Promise<ServiceLogTail> {
        this.authorize()
        return this.controller.startServiceLogTail(this, request, listener)
    }

    async designateHomeMeter(): Promise<HomeMeterDesignation> {
        throw new Error('Home meter is not scripted on FakeController')
    }

    async getMembers(): Promise<HouseholdMember[]> {
        this.authorize()
        return structuredClone(this.controller.members)
    }

    /** Owners only; demoting an Owner rotates the Backup key, as Core does. */
    async setMemberRole(
        memberId: string,
        role: MembershipRole
    ): Promise<HouseholdMember> {
        this.authorize()
        this.controller.requireOwner()
        const members = this.controller.members
        const member = members.find((m) => m.id === memberId)
        if (!member) {
            throw new SignedRefusal('member_not_found', 'No such member', 404)
        }
        const owners = members.filter((m) => m.role === 'owner')
        if (
            member.role === 'owner' &&
            role === 'member' &&
            owners.length === 1
        ) {
            throw new SignedRefusal(
                'last_owner',
                'The Home needs at least one Owner',
                409
            )
        }
        const changed = { ...member, role }
        this.controller.members = members.map((m) =>
            m.id === memberId ? changed : m
        )
        if (member.role === 'owner' && role === 'member') {
            this.controller.rotateBackupKey()
        }
        return structuredClone(changed)
    }

    /**
     * Ends a Membership, or a pending one's Invitation. The fake doesn't
     * know which Member is calling, so it lets anyone remove anyone; Core
     * lets a Member remove only themselves. Removing an active Owner
     * rotates the Backup key, as Core does.
     */
    async removeMember(memberId: string): Promise<void> {
        this.authorize()
        const members = this.controller.members
        const member = members.find((m) => m.id === memberId)
        if (!member) {
            throw new SignedRefusal('member_not_found', 'No such member', 404)
        }
        // As Core: a Member removes only themselves.
        const callerUserId = this.controller.accessClients.find(
            (client) => client.id === this.accessClientId
        )?.userId
        const isSelf = member.userId !== null && member.userId === callerUserId
        if (!isSelf) this.controller.requireOwner()
        const activeOwner =
            member.role === 'owner' && member.status === 'active'
        const activeOwners = members.filter(
            (m) => m.role === 'owner' && m.status === 'active'
        )
        if (activeOwner && activeOwners.length === 1) {
            throw new SignedRefusal(
                'last_owner',
                'The Home needs at least one Owner',
                409
            )
        }
        this.controller.members = members.filter((m) => m.id !== memberId)
        if (activeOwner) this.controller.rotateBackupKey()
    }

    /** Owners only, on a Local link: a new Recovery Key, shown once. */
    async replaceRecoveryKey(): Promise<string> {
        this.authorize()
        this.controller.refuseOffLocalLink('replaceRecoveryKey', this.mode)
        this.controller.requireOwner()
        this.controller.recoveryKeysIssued += 1
        return `NEW0-KEY0-${String(this.controller.recoveryKeysIssued).padStart(4, '0')}-AAAA-BBBB-CCCC-DDDD-EEEE`
    }

    async listAccessClients(): Promise<AccessClient[]> {
        this.authorize()
        return structuredClone(this.controller.accessClients)
    }

    /** Revoking an active Owner's Access Client rotates the Backup key, as Core does. */
    async revokeAccessClient(accessClientId: string): Promise<void> {
        this.authorize()
        const { accessClients, members } = this.controller
        const userId = accessClients.find(
            (client) => client.id === accessClientId
        )?.userId
        const ownersDevice = members.some(
            (member) =>
                member.role === 'owner' &&
                member.status === 'active' &&
                member.userId !== null &&
                member.userId === userId
        )
        this.controller.revokeAccessClient(accessClientId)
        this.controller.revokedAccessClients.push(accessClientId)
        // As Core, which deletes the revoked device.
        this.controller.accessClients = accessClients.filter(
            (client) => client.id !== accessClientId
        )
        if (ownersDevice) this.controller.rotateBackupKey()
    }

    async listAccessClientApprovals(): Promise<AccessClientApproval[]> {
        this.authorize()
        return this.controller.pendingApprovals()
    }

    async decideAccessClientApproval(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval> {
        this.authorize()
        return this.controller.decideApproval(approvalId, decision, this.mode)
    }

    async approveChannelHandoff(
        offer: Omit<ChannelHandoffRequest, 'type'>
    ): Promise<ApprovedChannelHandoff> {
        this.authorize()
        return this.controller.approveChannelHandoff(offer, this.mode)
    }

    async getReleaseStatus(): Promise<UpdateStatusResponse> {
        this.authorize()
        await this.controller.releaseCheck
        // The rule lives on the controller so LAN and Relay agree.
        return this.controller.readRelease(this.mode)
    }

    async getLocalReleaseStatus(): Promise<LocalReleaseStatus> {
        this.authorize()
        return this.controller.readLocalRelease()
    }

    async installRelease(
        platformVersion?: string
    ): Promise<ApplyUpdateResponse> {
        this.authorize()
        return this.controller.startReleaseUpdate({
            type: 'install',
            via: this.mode,
            platformVersion,
        })
    }

    async rollbackRelease(): Promise<ApplyUpdateResponse> {
        this.authorize()
        return this.controller.startReleaseUpdate({
            type: 'rollback',
            via: this.mode,
        })
    }

    async switchReleaseChannel(
        channel: ReleaseChannel
    ): Promise<SwitchReleaseChannelResponse> {
        this.authorize()
        return this.controller.switchReleaseChannel({
            channel,
            via: this.mode,
        })
    }

    subscribeEvents(cb: (event: DeviceEvent) => void): () => void {
        this.listeners.add(cb)
        return () => {
            this.listeners.delete(cb)
        }
    }

    private reachable(): boolean {
        const { clientNetwork } = this.controller
        return this.mode === 'lan'
            ? clientNetwork.homeNetwork && this.controller.lanReachable
            : clientNetwork.relay && this.controller.relayReachable
    }

    private authorize(): void {
        if (this.failed || !this.reachable()) {
            throw new ApiError('network_error', 'Network Error')
        }
        const id = this.accessClientId
        this.controller.presentedAccessClientIds.push(id)
        if (id === null) {
            throw new ApiError('not_paired', 'No keys for this Home')
        }
        // As the envelope client reports them once verified: a sealed reply.
        if (this.controller.tombstoned(id)) {
            throw new SignedRefusal(
                'tombstoned_access_client',
                'This Access Client was revoked',
                401
            )
        }
        if (!this.controller.accepts(id)) {
            throw new SignedRefusal(
                'unknown_access_client',
                'This Controller does not know this Access Client',
                401
            )
        }
    }
}

function requireName(raw: string): string {
    const name = raw.trim()
    if (!name || name.length > 255) {
        throw new ApiError(
            'invalid_name',
            'Names must be 1 to 255 characters',
            400
        )
    }
    return name
}

/** A healthy Raspberry Pi 5 Controller with every service up. */
export function healthySystemStatus(): SystemStatus {
    const gib = 1024 ** 3
    const since = '2026-11-30T12:00:00Z'
    const ok = (value: number, unit: Reading['unit']): Reading => ({
        value,
        unit,
        level: 'ok',
    })
    return {
        identity: {
            platformVersion: '0.3.0',
            releaseChannel: 'stable',
            coreUptime: ok(600, 'seconds'),
            hostUptime: ok(3600, 'seconds'),
            controllerId: 'nemu_00000000feedbeef',
            hardware: { kind: 'model', name: 'Raspberry Pi 5 Model B Rev 1.0' },
        },
        host: {
            cpu: ok(12.5, 'percent'),
            cpuTemperature: ok(48.5, 'celsius'),
            memoryUsed: ok(2 * gib, 'bytes'),
            memoryTotal: ok(8 * gib, 'bytes'),
        },
        storage: {
            diskTotal: ok(32 * gib, 'bytes'),
            diskUsed: ok(8 * gib, 'bytes'),
            diskFree: ok(24 * gib, 'bytes'),
            databaseSize: ok(gib / 4, 'bytes'),
            historyUsage: ok(gib / 8, 'bytes'),
            historyBudget: ok(2 * gib, 'bytes'),
            freeSpaceFloor: ok(8 * gib, 'bytes'),
        },
        services: [
            'core',
            'postgresql',
            'mqttBroker',
            'zigbee',
            'matter',
            'relayLink',
        ].map(
            (service): ServiceReport => ({
                service,
                status: 'up',
                level: 'ok',
                since,
            })
        ),
        trustworthyTime: true,
    }
}

/** Core's refusal when it can't register with the Canary Convex. */
const CANARY_REGISTRATION_FAILED =
    'The Home couldn’t register with the Canary cloud service, so it stays on Stable. Try again later.'

const FAKE_UPDATE_STEPS: Record<UpdateKind, [UpdateStep, ...UpdateStep[]]> = {
    install: ['preparing', 'installing', 'checkingHealth'],
    rollback: ['rollingBack', 'checkingHealth'],
}

function newBackupKey(generation: number): BackupKey {
    return {
        generation,
        privateKey: crypto.getRandomValues(new Uint8Array(32)),
    }
}

/**
 * Connectors that route Local links, the Relay, and the Updater's status to
 * fake Controllers. A Local link opens to the Controller of that Home while
 * this device is on its network and it answers there.
 */
export function fakeControllerConnectors(
    ...controllers: FakeController[]
): ControllerConnectors {
    const home = (controllerId: string) =>
        controllers.find((candidate) => candidate.controllerId === controllerId)

    return {
        createLocalLinkTransport({ controllerId, accessClientId }) {
            return (
                home(controllerId)?.createTransport('lan', accessClientId) ??
                null
            )
        },
        createRelayTransport({ controllerId, accessClientId }) {
            return (
                home(controllerId)?.createTransport('relay', accessClientId) ??
                null
            )
        },
        async readUpdaterStatus({ controllerId }) {
            const controller = home(controllerId)
            if (!controller?.clientNetwork.homeNetwork) {
                throw new ApiError('network_error', 'Network Error')
            }
            return controller.readLanUpdateStatus()
        },
        async onHomeNetwork() {
            if (controllers.some((c) => !c.clientNetwork.homeNetworkSignal)) {
                return 'unknown'
            }
            return controllers.some(
                (controller) => controller.clientNetwork.homeNetwork
            )
                ? 'reached'
                : 'unreached'
        },
    }
}

/**
 * Pairs `keyStore` with a fake Controller the way `pairLocally` does:
 * new keys from the store, an enrollment from the Controller, then `save`.
 * The grant and pinned keys are placeholders; fake transports never check
 * them.
 */
export async function pairFakeAccessClient(
    controller: FakeController,
    keyStore: AccessClientKeyStore,
    options: { accessClientId?: string } = {}
): Promise<AccessClientRecord> {
    const keys = await keyStore.generate()
    const { accessClientId, membershipId } = controller.pairAccessClient(
        options.accessClientId
    )
    const record: AccessClientRecord = {
        keys,
        enrollment: {
            controllerId: controller.controllerId,
            accessClientId,
            membershipId,
            grant: 'fake.grant.signature',
            controllerSigningKey: new Uint8Array(32).fill(1),
            controllerEncryptionKey: new Uint8Array(32).fill(2),
        },
    }
    await keyStore.save(record)
    return record
}

/**
 * Keeps `keys` with a fake Controller's Channel handoff grant, as
 * `collectChannelHandoff` does with a real one. The fake's grant, keys and
 * signatures are placeholders, which `collectChannelHandoff` would refuse.
 */
export async function collectFakeChannelHandoff(
    keyStore: AccessClientKeyStore,
    keys: AccessClientKeys,
    grant: ChannelHandoffGrant
): Promise<AccessClientRecord> {
    const record: AccessClientRecord = {
        keys,
        enrollment: {
            controllerId: grant.controllerId,
            accessClientId: grant.accessClientId,
            membershipId: grant.membershipId,
            grant: grant.grant,
            controllerSigningKey: new Uint8Array(32).fill(1),
            controllerEncryptionKey: new Uint8Array(32).fill(2),
        },
    }
    await keyStore.save(record)
    return record
}

/** A placeholder enrollment; fake transports never check keys or grants. */
function fakeRecord(
    controllerId: string,
    accessClientId: string,
    seed: number
): AccessClientRecord {
    return {
        keys: accessClientKeysFromSecrets(
            new Uint8Array(32).fill(seed),
            new Uint8Array(32).fill(seed + 1)
        ),
        enrollment: {
            controllerId,
            accessClientId,
            membershipId: 'membership',
            grant: 'fake.grant.signature',
            controllerSigningKey: new Uint8Array(32).fill(1),
            controllerEncryptionKey: new Uint8Array(32).fill(2),
        },
    }
}

/**
 * A memory key store already holding keys for each Home, keyed by
 * Controller ID: `{ 'home-a': 'client-a' }` is this client paired with
 * `home-a` as Access Client `client-a`. Give the fake Controller the same ID
 * in `acceptedAccessClients`.
 */
/**
 * A Home backup file whose clear header says what `header` does, as
 * `readBackupHeader` reads it, followed by `payloadBytes` random bytes.
 */
export function fakeBackupFile(header: {
    controllerId: string
    keyGeneration?: number
    /** The Backup public key, 32 bytes; zeros by default. */
    publicKey?: Uint8Array
    platformVersion?: string
    createdAt?: number
    payloadBytes?: number
}): Uint8Array<ArrayBuffer> {
    const base64 = (bytes: Uint8Array) => {
        let text = ''
        for (const byte of bytes) text += String.fromCharCode(byte)
        return btoa(text)
    }
    const json = new TextEncoder().encode(
        JSON.stringify({
            formatVersion: 1,
            release: { platformVersion: header.platformVersion ?? '0.4.0' },
            keyGeneration: header.keyGeneration ?? 1,
            createdAt: header.createdAt ?? 1_700_000_000,
            controllerId: header.controllerId,
            identityKey: base64(new Uint8Array(32).fill(21)),
            publicKey: base64(header.publicKey ?? new Uint8Array(32)),
            ephemeralPublicKey: base64(new Uint8Array(32)),
            salt: base64(new Uint8Array(32)),
            keyCheck: base64(new Uint8Array(32)),
        })
    )
    const payload = header.payloadBytes ?? 8
    const file = new Uint8Array(12 + json.length + payload)
    file.set(new TextEncoder().encode('NEMUHOME'))
    new DataView(file.buffer).setUint32(8, json.length)
    file.set(json, 12)
    file.set(crypto.getRandomValues(new Uint8Array(payload)), 12 + json.length)
    return file
}

export function fakeAccessClientKeyStore(
    enrolled: Record<string, string> = {}
): AccessClientKeyStore {
    const store = createMemoryAccessClientKeyStore()
    const records = new Map(
        Object.entries(enrolled).map(([controllerId, id], index) => [
            controllerId,
            fakeRecord(controllerId, id, 10 + 2 * index),
        ])
    )
    return {
        generate: () => store.generate(),
        save: async (record) => {
            records.set(record.enrollment.controllerId, record)
        },
        load: async (controllerId) => records.get(controllerId) ?? null,
        clear: async (controllerId) => {
            records.delete(controllerId)
        },
    }
}

export { createMemoryAccessClientKeyStore } from './access-client-keys.ts'
export { FakeAutomations } from './fake-automations.ts'
export { FakeCloud, type FakeCloudGrant } from './fake-cloud.ts'
export type { FakePairingControllerOptions } from './fake-pairing-controller.ts'
export { FakePairingController } from './fake-pairing-controller.ts'

/**
 * Opens a Local link to an unclaimed fake Controller, as Restore a Home
 * does: each call is a new link, since Core restarts during the restore.
 * Like a real Local link, it opens only to the Controller asked for, and
 * the restored Home answers as the backup's.
 */
export function fakeLocalLinkTo(
    pairing: FakePairingController
): (controllerId: string, signal?: AbortSignal) => Promise<LocalLink> {
    const core = new FakeLinkController({ pairing })
    return async (controllerId) => {
        if (controllerId !== pairing.answersAs) {
            throw new ApiError(
                'not_on_home_network',
                'No Local link opened to that Controller'
            )
        }
        return new LocalLink(dataChannelPipe(core.connect()))
    }
}
