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
    type ControllerNetwork,
    type ControllerRequest,
    type ControllerWifiNetwork,
    type CreateRoomRequest,
    controllerNetworkErrorCode,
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
    type InstallOsReleaseErrorCode,
    type JoinControllerWifiRequest,
    type LanUpdateStatus,
    LOCAL_LINK_ONLY_REQUESTS,
    type LocalBackupPiece,
    type LocalBackupRecord,
    type LocalReleaseStatus,
    MAINTENANCE_ERROR_CODE,
    type MatterWifiResponse,
    type MembershipRole,
    type OsStatus,
    type OsUpdateResult,
    type OsUpdateStep,
    type PatchDeviceRequest,
    type PatchOutletRequest,
    type PatchRoomRequest,
    type PermitJoinResponse,
    RELAY_DISCONNECTED_ERROR_CODE,
    RELAY_PLAN_REQUIRED_ERROR_CODE,
    RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE,
    type Reading,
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
    type ServiceLogTailEndReason,
    type ServiceReport,
    type ServiceRestart,
    type ServiceRestartErrorCode,
    type ServiceStatus,
    type SessionResponse,
    type SessionRole,
    type StepProgress,
    type SwitchReleaseChannelResponse,
    type SystemStatus,
    serviceLogErrorCode,
    serviceRestartErrorCode,
    type UpdateKind,
    type UpdateStatusResponse,
    type UpdateStep,
    type UpdateWindow,
    updateWindowErrorCode,
    type WifiChange,
    type WifiChangeFailure,
} from '@nemu/protocol'
import {
    b64urlDecode,
    b64urlEncode,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { z } from 'zod'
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
import { REMOTE_ACCESS_NEEDS_PLAN } from './copy.ts'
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
    baseUrl?: string
    lanReachable?: boolean
    relayReachable?: boolean
    relayCovered?: boolean
    acceptedAccessClients?: string[]
    otherMembershipAccessClients?: string[]
    devices?: Device[]
    rooms?: Room[]
    homeMeter?: HomeMeterDesignation | null
    role?: SessionRole
    features?: string[]
    cloud?: FakeCloud
}

type TransportMode = 'lan' | 'relay'

export type FakeOsUpdateEnding = 'installed' | 'fellBack' | 'neverAnswers'

type WithoutTimes<Result> = Result extends unknown
    ? Omit<Result, 'startedAt' | 'finishedAt' | 'osVersion'>
    : never
export type FakeOsUpdateEnded = WithoutTimes<OsUpdateResult>

export type FakeClientNetwork = {
    homeNetwork: boolean
    homeNetworkSignal: boolean
    relay: boolean
}

type RestoreKeyFields = Omit<
    BeginRestoreRequest,
    'confirm' | 'previousControllerRetired'
>

type AvailableControllerNetwork = Extract<
    ControllerNetwork,
    { available: true }
>

export class FakeController {
    readonly controllerId: string
    name: string
    baseUrl: string
    lanReachable: boolean
    relayReachable: boolean
    relayCovered: boolean
    relayRefusals = 0
    readonly clientNetwork: FakeClientNetwork = {
        homeNetwork: true,
        homeNetworkSignal: true,
        relay: true,
    }
    devices: Device[]
    rooms: Room[]
    homeMeter: HomeMeterDesignation | null
    history: (query: HistoryQuery) => HistoryQueryRead = () => {
        throw new Error('History is not scripted on FakeController')
    }
    readonly historyQueries: Array<{
        query: HistoryQuery
        via: TransportMode
    }> = []
    devicesAvailable = true
    roomsAvailable = true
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
    readonly commands: Array<{ command: DeviceCommand; via: TransportMode }> =
        []
    membershipActive = true
    setupSupported = true
    readonly setupRequests: Array<{ type: string; via: TransportMode }> = []
    readonly removedDevices: Device[] = []
    private createdRooms = 0
    readonly presentedAccessClientIds: Array<string | null> = []
    lastOwner = false
    readonly leftVia: TransportMode[] = []
    readonly revokedVia: TransportMode[] = []
    zigbeeJoinOpenFor = 0
    matterCommissioning: CommissionRequest | null = null
    matterWifi: MatterWifiResponse = { configured: false }
    readonly commissioningRequests: Array<{
        type: string
        via: TransportMode
    }> = []
    readonly relayCommissioningAudit: Array<{
        protocol: 'matter' | 'zigbee'
    }> = []
    members: HouseholdMember[] = []
    accessClients: AccessClient[] = []
    readonly revokedAccessClients: string[] = []
    approvals: AccessClientApproval[] = []
    readonly approvalDecisions: Array<{
        approvalId: string
        decision: AccessClientApprovalDecision
        via: TransportMode
    }> = []
    readonly channelHandoffs: Array<{
        offer: Omit<ChannelHandoffRequest, 'type'>
        accessClientId: string
        via: TransportMode
    }> = []
    channelHandoffRefusal: string | null = null
    backupKey: BackupKey = newBackupKey(1)
    readonly backupKeyRequests: TransportMode[] = []
    backupKeyReply: (reply: BackupKeyReply) => BackupKeyReply = (reply) => reply

    recoveryKeysIssued = 0
    localBackups: LocalBackupRecord[] = []
    homeBackupFile: Uint8Array = new TextEncoder().encode('NEMUHOME fake Home')
    backupPieceBytes = 5
    readonly restores: Array<{
        key: RestoreKeyFields
        file: Uint8Array
    }> = []
    restoreAnswer:
        | 'started'
        | 'unanswered'
        | { refuse: string; platformVersion?: string } = 'started'
    restoreFailure: { code: string; platformVersion?: string } | null = null
    restoreOutcome: RestoreOutcome | null = null
    readonly cloud: FakeCloud | null
    cloudBackup: Pick<
        CloudBackupStatus,
        'enabled' | 'backupTime' | 'lastBackup' | 'lastSuccessAt'
    > = {
        enabled: false,
        backupTime: '03:30',
        lastBackup: null,
        lastSuccessAt: null,
    }
    cloudBackupNightsWithoutSuccess = 0
    updateWindow: UpdateWindow = { start: '03:00', end: '05:00' }
    controllerNetwork: ControllerNetwork = { available: false }
    wifiInReach: (ControllerWifiNetwork & { password?: string })[] = []
    deviceBeingAdded = false
    readonly wifiConfirmations: string[] = []
    private wifiChanges = 0
    private wifiPassword: string | undefined
    cloudRestoreProgress: CloudRestoreProgress | null = null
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

    rotateBackupKey(): void {
        this.backupKey = newBackupKey(this.backupKey.generation + 1)
    }
    releaseStatus: UpdateStatusResponse | null = null

    role: SessionRole
    features: string[]
    readonly automations: FakeAutomations
    systemStatus: SystemStatus = healthySystemStatus()
    readonly systemStatusRequests: TransportMode[] = []
    healthTrend: HealthTrend = { samples: [], events: [] }
    healthTrendPageSize = 500
    healthTrendUnreadable = false
    readonly healthTrendRequests: {
        via: TransportMode
        since: string | undefined
    }[] = []
    serviceRestartRefusal: ServiceRestartErrorCode | null = null
    readonly serviceRestarts: { via: TransportMode; service: string }[] = []
    serviceLog: ServiceLogSnapshot = { lines: [], truncated: false }
    logReaderAvailable = true
    serviceLogTailBurst: {
        lines: string[]
        end?: Exclude<ServiceLogTailEndReason, 'lanLost'>
    } = { lines: [] }
    readonly serviceLogRequests: ({
        via: TransportMode
    } & ServiceLogRequest)[] = []
    readonly serviceLogTailRequests: ({
        via: TransportMode
    } & ServiceLogRequest)[] = []
    private readonly serviceLogTails = new Set<{
        transport: FakeTransport
        listener: ServiceLogTailListener
    }>()
    readonly sessionRequests: TransportMode[] = []
    readonly releaseStatusRequests: TransportMode[] = []
    previousPlatformVersion = '0.0.0'
    updaterServing = true
    reportsUpdates = true
    osReleaseInstallRefusal: InstallOsReleaseErrorCode | null = null
    osUpdateEnding: FakeOsUpdateEnding = 'installed'
    readonly osReleaseInstalls: TransportMode[] = []
    reportsLocalReleaseStatus = true
    releaseCheck: Promise<void> | null = null
    canaryConvexReachable = true
    readonly releaseUpdates: Array<{
        type: UpdateKind
        via: TransportMode
        platformVersion?: string
    }> = []
    readonly releaseChannelSwitches: Array<{
        channel: ReleaseChannel
        via: TransportMode
    }> = []
    private reachableBeforeRestart: { lan: boolean; relay: boolean } | null =
        null
    private readonly active: Set<string>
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
        this.relayCovered = options.relayCovered ?? true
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

    revokeAccessClient(accessClientId: string): void {
        this.active.delete(accessClientId)
    }

    forgetAccessClient(accessClientId: string): void {
        this.active.delete(accessClientId)
        this.paired.delete(accessClientId)
    }

    private nextAccessClientId(): string {
        this.issued += 1
        return `${this.controllerId}-access-client-${this.issued}`
    }

    pairAccessClient(accessClientId?: string): {
        accessClientId: string
        membershipId: string
    } {
        const id = accessClientId ?? this.nextAccessClientId()
        this.active.add(id)
        this.paired.add(id)
        return { accessClientId: id, membershipId: 'membership' }
    }

    tombstoned(accessClientId: string | null): boolean {
        return (
            accessClientId !== null &&
            this.paired.has(accessClientId) &&
            !this.active.has(accessClientId)
        )
    }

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

    revokeCurrent(accessClientId: string, via: TransportMode): void {
        this.active.delete(accessClientId)
        this.revokedVia.push(via)
        if (this.role === 'owner') this.rotateBackupKey()
    }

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

    requestApproval(approval: AccessClientApproval): void {
        this.approvals = [...this.approvals, structuredClone(approval)]
        this.emit({ type: 'accessClientApproval', approval })
    }

    pendingApprovals(): AccessClientApproval[] {
        return structuredClone(
            this.approvals.filter((approval) => approval.state === 'pending')
        )
    }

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

    commissioningStep(progress: CommissioningProgress): void {
        this.emit({ type: 'commissioningStep', ...progress })
    }

    joinDevice(device: Device): void {
        this.devices = [...this.devices, structuredClone(device)]
        this.matterCommissioning = null
    }

    commission<T>(
        type: ControllerRequest['type'],
        via: TransportMode,
        apply: () => T,
        starts?: 'matter' | 'zigbee'
    ): T {
        this.refuseOffLocalLink(type, via)
        this.requireActiveMembership()
        if (via === 'relay' && starts) {
            this.relayCommissioningAudit.push({ protocol: starts })
        }
        this.commissioningRequests.push({ type, via })
        return apply()
    }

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

    requireActiveMembership(): void {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
    }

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
        const {
            update: _update,
            lastUpdateResult: _result,
            os: _os,
            ...older
        } = release
        return older
    }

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

    readLanUpdateStatus(): LanUpdateStatus {
        if (
            !this.clientNetwork.homeNetwork ||
            !this.updaterServing ||
            !this.reportsUpdates
        ) {
            throw new ApiError('network_error', 'Network Error')
        }
        const update = this.releaseStatus?.update
        if (update) {
            return {
                updating: true,
                kind: update.kind,
                step: update.step,
                stepProgress: { ...update.stepProgress },
            }
        }
        const osUpdate = this.releaseStatus?.os?.update
        return {
            updating: false,
            kind: null,
            step: null,
            stepProgress: null,
            ...(osUpdate &&
                osUpdate.step !== 'readyToRestart' && {
                    osUpdate: {
                        step: osUpdate.step,
                        stepProgress: { ...osUpdate.stepProgress },
                    },
                }),
        }
    }

    startOsReleaseInstall(via: TransportMode): ApplyUpdateResponse {
        this.requireOwner()
        if (this.osReleaseInstallRefusal) {
            throw new ApiError(
                this.osReleaseInstallRefusal,
                `The Controller refused: ${this.osReleaseInstallRefusal}`,
                409
            )
        }
        this.osReleaseInstalls.push(via)
        this.requireOs().lastUpdateResult = undefined
        this.playOsUpdate(this.osUpdateEnding)
        return { started: true }
    }

    beginOsUpdate(): void {
        const os = this.requireOs()
        if (os.osRelease.result !== 'available') {
            throw new ApiError('no_os_release', 'No OS release', 409)
        }
        os.update = {
            step: 'downloading',
            stepProgress: { done: 0, total: 100 },
            startedAt: new Date().toISOString(),
            targetOsVersion: os.osRelease.osVersion,
            previousOsVersion: os.osVersion,
        }
    }

    advanceOsUpdate(
        step: OsUpdateStep,
        stepProgress: StepProgress = { done: 0, total: 0 }
    ): void {
        const { update } = this.requireOs()
        if (!update) throw new Error('No OS update is running')
        update.step = step
        update.stepProgress = stepProgress
    }

    finishOsUpdate(ended: FakeOsUpdateEnded): void {
        const os = this.requireOs()
        if (!os.update) throw new Error('No OS update is running')
        const { startedAt, targetOsVersion } = os.update
        os.lastUpdateResult = {
            ...ended,
            startedAt,
            finishedAt: new Date().toISOString(),
            osVersion: targetOsVersion,
        }
        os.update = undefined
        if (ended.outcome === 'installed' && targetOsVersion) {
            os.osVersion = targetOsVersion
            os.osRelease = { result: 'noneToInstall' }
        }
        this.updaterServing = true
        this.finishRestart()
    }

    playOsUpdate(ending: FakeOsUpdateEnding): void {
        const written = this.requireOs().update?.step === 'readyToRestart'
        if (!written) this.beginOsUpdate()
        const goQuiet = (step: OsUpdateStep) => () => {
            this.advanceOsUpdate(step)
            this.updaterServing = false
            this.restart()
        }
        const updaterAnswers = () => {
            this.updaterServing = true
            this.advanceOsUpdate('checkingHealth', { done: 0, total: 60 })
        }
        const scene: [afterMs: number, happens: () => void][] = []
        if (!written)
            scene.push([10_000, () => this.advanceOsUpdate('writing')])
        scene.push(
            [10_000, () => this.advanceOsUpdate('stoppingServices')],
            [10_000, goQuiet('restarting')]
        )
        if (ending === 'installed') {
            scene.push(
                [60_000, updaterAnswers],
                [30_000, () => this.finishRestart()],
                [30_000, () => this.finishOsUpdate({ outcome: 'installed' })]
            )
        }
        if (ending === 'fellBack') {
            scene.push(
                [60_000, updaterAnswers],
                [60_000, () => this.advanceOsUpdate('fallingBack')],
                [10_000, goQuiet('fallingBack')],
                [
                    60_000,
                    () =>
                        this.finishOsUpdate({
                            outcome: 'fellBack',
                            reason: { kind: 'unhealthy', service: 'zigbee' },
                        }),
                ]
            )
        }
        let at = 0
        for (const [afterMs, happens] of scene) {
            at += afterMs
            setTimeout(happens, at)
        }
    }

    private requireOs(): OsStatus {
        const { os } = this.requireReleaseStatus()
        if (!os) throw new ApiError('no_os_release', 'Not nemuOS', 409)
        return os
    }

    requireCloud(): FakeCloud {
        if (!this.cloud) {
            throw new ApiError('cloud_unavailable', 'No Convex link', 503)
        }
        return this.cloud
    }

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

    finishRestart(): void {
        if (!this.reachableBeforeRestart) return
        this.cloudRestoreProgress = null
        this.lanReachable = this.reachableBeforeRestart.lan
        this.relayReachable = this.reachableBeforeRestart.relay
        this.reachableBeforeRestart = null
    }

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

    readHealthTrend(via: TransportMode, since?: string): HealthTrendPage {
        if (!this.membershipActive) {
            throw new ApiError(
                'inactive_membership',
                'This Membership is not active',
                403
            )
        }
        if (this.healthTrendUnreadable) {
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

    readServiceLog(
        via: TransportMode,
        request: ServiceLogRequest
    ): ServiceLogSnapshot {
        this.refuseServiceLog(via)
        this.serviceLogRequests.push({ via, ...request })
        return structuredClone(this.serviceLog)
    }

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

    appendServiceLog(line: string): void {
        for (const { listener } of this.serviceLogTails) listener.onLine(line)
    }

    endServiceLogTailsFromCore(
        reason: Exclude<ServiceLogTailEndReason, 'lanLost'>
    ): void {
        for (const tail of this.serviceLogTails) {
            this.serviceLogTails.delete(tail)
            tail.listener.onEnd(reason)
        }
    }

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

    useNemuOsNetwork(): void {
        this.controllerNetwork = {
            available: true,
            connections: [
                {
                    kind: 'ethernet',
                    interface: 'end0',
                    connected: true,
                    addresses: ['192.168.1.20'],
                },
                {
                    kind: 'wifi',
                    interface: 'wlan0',
                    connected: false,
                    addresses: [],
                    ssid: null,
                    signal: null,
                },
            ],
            savedWifi: null,
            change: null,
            lastChange: null,
        }
        this.wifiInReach = [
            {
                ssid: 'Hearth',
                signal: 82,
                needsPassword: true,
                password: 'warm-embers',
            },
            { ssid: 'Porch guest', signal: 41, needsPassword: false },
        ]
    }

    requireControllerNetwork(): AvailableControllerNetwork {
        if (!this.controllerNetwork.available) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.unavailable,
                'Nemu only manages the network of a Controller on nemuOS.'
            )
        }
        return this.controllerNetwork
    }

    unplugEthernet(): void {
        const network = this.requireControllerNetwork()
        for (const connection of network.connections) {
            if (connection.kind !== 'ethernet') continue
            connection.connected = false
            connection.addresses = []
        }
        if (network.savedWifi) network.savedWifi.canForget = false
    }

    plugEthernetIn(): void {
        const network = this.requireControllerNetwork()
        for (const connection of network.connections) {
            if (connection.kind !== 'ethernet') continue
            connection.connected = true
            connection.addresses = ['192.168.1.20']
        }
        if (network.savedWifi) network.savedWifi.canForget = true
    }

    startWifiChange({ ssid, password }: JoinControllerWifiRequest): void {
        const network = this.requireControllerNetwork()
        if (this.deviceBeingAdded) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.deviceBeingAdded,
                'A Device is being added.'
            )
        }
        if (network.change) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.changeRunning,
                'The Controller is already joining a network.'
            )
        }
        if (password !== undefined && password.length < 8) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.invalidPassword,
                'A Wi-Fi password has at least 8 characters.'
            )
        }
        this.wifiChanges += 1
        this.wifiPassword = password
        network.change = {
            id: `wifi-change-${this.wifiChanges}`,
            ssid,
            step: 'joining',
            secondsLeft: 90,
        }
        network.lastChange = null
    }

    finishWifiJoin(): void {
        const change = this.requireWifiChange()
        const found = this.wifiInReach.find(({ ssid }) => ssid === change.ssid)
        if (!found) this.rollBackWifi('networkNotFound')
        else if (found.password !== this.wifiPassword) {
            this.rollBackWifi('wrongPassword')
        } else {
            change.step = 'awaitingConfirmation'
            change.secondsLeft = 60
        }
    }

    rollBackWifi(reason: WifiChangeFailure): void {
        const { id, ssid } = this.requireWifiChange()
        const network = this.requireControllerNetwork()
        network.change = null
        network.lastChange = { id, ssid, outcome: 'rolledBack', reason }
    }

    keepWifi(changeId: string): void {
        const network = this.requireControllerNetwork()
        const change = network.change
        if (change?.id !== changeId) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.noSuchChange,
                'That change has ended.'
            )
        }
        if (change.step !== 'awaitingConfirmation') {
            throw new SignedRefusal(
                controllerNetworkErrorCode.notJoinedYet,
                'The Controller hasn’t joined yet.'
            )
        }
        this.wifiConfirmations.push(changeId)
        const { id, ssid } = change
        network.change = null
        network.lastChange = { id, ssid, outcome: 'joined' }
        network.savedWifi = {
            ssid,
            canForget: network.connections.some(
                ({ kind, connected }) => kind === 'ethernet' && connected
            ),
        }
        for (const connection of network.connections) {
            if (connection.kind !== 'wifi') continue
            connection.connected = true
            connection.ssid = ssid
            connection.addresses = ['192.168.1.57']
            connection.signal =
                this.wifiInReach.find((near) => near.ssid === ssid)?.signal ??
                null
        }
    }

    forgetWifi(): void {
        const network = this.requireControllerNetwork()
        if (network.change) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.changeRunning,
                'The Controller is joining a network.'
            )
        }
        if (!network.savedWifi) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.nothingSaved,
                'No Wi-Fi network is saved.'
            )
        }
        if (!network.savedWifi.canForget) {
            throw new SignedRefusal(
                controllerNetworkErrorCode.onlyConnection,
                'It is the Controller’s only connection.'
            )
        }
        network.savedWifi = null
        for (const connection of network.connections) {
            if (connection.kind !== 'wifi') continue
            connection.connected = false
            connection.ssid = null
            connection.signal = null
            connection.addresses = []
        }
    }

    private requireWifiChange(): WifiChange {
        const { change } = this.requireControllerNetwork()
        if (!change) throw new Error('No Wi-Fi change is running')
        return change
    }

    takeServiceDown(service: string): void {
        this.changeService(service, {
            status: 'down',
            level: LEVEL_OF_STATUS.down,
            since: new Date().toISOString(),
            restartable: !NOT_RESTARTED_BY_HAND.has(service),
        })
    }

    finishServiceRestart(
        service: string,
        outcome: Exclude<ServiceRestart['outcome'], 'running'>
    ): void {
        const { latestRestart } = this.serviceReport(service)
        if (latestRestart === null) {
            throw new Error(`Nothing restarted ${service}`)
        }
        const finishedAt = new Date().toISOString()
        this.changeService(service, {
            latestRestart: { ...latestRestart, outcome, finishedAt },
            ...(outcome === 'worked' && {
                status: 'up',
                level: LEVEL_OF_STATUS.up,
                since: finishedAt,
                restartable: false,
            }),
        })
    }

    startServiceRestart(
        via: TransportMode,
        service: string
    ): RestartServiceResponse {
        this.requireOwner()
        const refuse = (code: ServiceRestartErrorCode) =>
            via === 'relay'
                ? new SignedRefusal(code, 'the Controller refused')
                : new ApiError(code, 'the Controller refused')
        if (NOT_RESTARTED_BY_HAND.has(service)) {
            throw refuse(serviceRestartErrorCode.serviceNotRestartable)
        }
        const { status, latestRestart } = this.serviceReport(service)
        if (status !== 'down') {
            throw refuse(serviceRestartErrorCode.serviceNotDown)
        }
        if (this.serviceRestartRefusal !== null) {
            throw refuse(this.serviceRestartRefusal)
        }
        this.serviceRestarts.push({ via, service })
        if (latestRestart?.outcome !== 'running') {
            this.changeService(service, {
                latestRestart: {
                    trigger: 'owner',
                    startedAt: new Date().toISOString(),
                    outcome: 'running',
                },
                gaveUp: false,
            })
        }
        return { started: true }
    }

    private serviceReport(service: string): ServiceReport {
        const report = this.systemStatus.services.find(
            (candidate) => candidate.service === service
        )
        if (!report) throw new Error(`No service named ${service}`)
        return report
    }

    private changeService(
        service: string,
        changes: Partial<ServiceReport>
    ): void {
        Object.assign(this.serviceReport(service), changes)
    }

    setDevices(devices: Device[]): void {
        this.devices = devices
    }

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

    renameDevice({ deviceId, name }: RenameDeviceRequest): Device {
        const device = this.requireDevice(deviceId)
        device.name = requireName(name)
        return structuredClone(device)
    }

    renameOutlet(deviceId: string, outletId: string, name: string): void {
        const device = this.requireDevice(deviceId)
        if (device.protocol !== 'matter') {
            throw new ApiError(
                'outlet_rename_unsupported',
                'only Matter power-strip outlets can be renamed',
                400
            )
        }
        const outlets = z
            .array(z.looseObject({ id: z.string() }))
            .parse(device.state?.outlets)
        device.state = {
            ...device.state,
            outlets: outlets.map((outlet) =>
                outlet.id === outletId
                    ? { ...outlet, name: requireName(name) }
                    : outlet
            ),
        }
    }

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

    removeDevice(deviceId: string): void {
        const device = this.requireDevice(deviceId)
        this.devices = this.devices.filter((other) => other !== device)
        this.removedDevices.push(device)
    }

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

    updateRoom(roomId: string, patch: PatchRoomRequest): Room {
        const room = this.requireRoom(roomId)
        if (patch.name !== undefined) room.name = requireName(patch.name)
        if (patch.sortOrder !== undefined) room.sortOrder = patch.sortOrder
        return structuredClone(room)
    }

    readonly deletedRooms: Array<{
        roomId: string
        destinationRoomId: string | null
        via: TransportMode
    }> = []

    readonly roomDeletionAudit: Array<{
        roomId: string
        roomName: string
        destinationRoomId: string | null
        devicesMoved: number
        componentsMoved: number
    }> = []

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

    loseLan(): void {
        this.lanReachable = false
        for (const transport of this.transports) {
            if (transport.mode === 'lan') transport.fail()
        }
    }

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

    track(transport: FakeTransport, connected: boolean): void {
        if (connected) this.transports.add(transport)
        else this.transports.delete(transport)
    }
}

export class FakeTransport implements ControllerTransport {
    readonly mode: TransportMode
    private readonly controller: FakeController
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
        this.requireRelayCoverage()
        if (!this.reachable()) {
            throw new ApiError('network_error', 'Network Error')
        }
        this.failed = false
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

    async patchOutlet(
        deviceId: string,
        outletId: string,
        { name }: PatchOutletRequest
    ): Promise<void> {
        this.setup('patchOutlet', () =>
            this.controller.renameOutlet(deviceId, outletId, name)
        )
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
            seconds > 0 ? 'zigbee' : undefined
        )
    }

    async commissionMatter(
        request: CommissionRequest
    ): Promise<CommissionResponse> {
        return this.commission(
            'commissionMatter',
            () => {
                this.controller.matterCommissioning = structuredClone(request)
                return { ok: true }
            },
            'matter'
        )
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

    async getUpdateWindow(): Promise<UpdateWindow> {
        this.authorize()
        this.controller.requireActiveMembership()
        return { ...this.controller.updateWindow }
    }

    async setUpdateWindow(window: UpdateWindow): Promise<UpdateWindow> {
        this.ownerRequest('setUpdateWindow')
        const [start, end] = [window.start, window.end].map((time) => {
            const parts = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
            if (!parts) {
                throw new SignedRefusal(
                    updateWindowErrorCode.invalidTime,
                    'The Update window starts and ends at HH:MM, 00:00 to 23:59.'
                )
            }
            return Number(parts[1]) * 60 + Number(parts[2])
        }) as [number, number]
        if ((end - start + 24 * 60) % (24 * 60) < 60) {
            throw new SignedRefusal(
                updateWindowErrorCode.tooShort,
                'The Update window must last at least 1 hour.'
            )
        }
        this.controller.updateWindow = { ...window }
        const os = this.controller.releaseStatus?.os
        if (os) os.updateWindow = { ...os.updateWindow, ...window }
        return { ...window }
    }

    async getControllerNetwork(): Promise<ControllerNetwork> {
        this.authorize()
        this.controller.requireActiveMembership()
        return structuredClone(this.controller.controllerNetwork)
    }

    async listControllerWifiNetworks(): Promise<ControllerWifiNetwork[]> {
        this.ownerRequest('listControllerWifiNetworks')
        this.controller.requireControllerNetwork()
        return this.controller.wifiInReach.map(
            ({ ssid, signal, needsPassword }) => ({
                ssid,
                signal,
                needsPassword,
            })
        )
    }

    async joinControllerWifi(
        request: JoinControllerWifiRequest
    ): Promise<ControllerNetwork> {
        this.ownerRequest('joinControllerWifi')
        this.controller.startWifiChange(request)
        return structuredClone(this.controller.controllerNetwork)
    }

    async confirmControllerWifi(changeId: string): Promise<ControllerNetwork> {
        this.ownerRequest('confirmControllerWifi')
        this.controller.keepWifi(changeId)
        return structuredClone(this.controller.controllerNetwork)
    }

    async forgetControllerWifi(): Promise<ControllerNetwork> {
        this.ownerRequest('forgetControllerWifi')
        this.controller.forgetWifi()
        return structuredClone(this.controller.controllerNetwork)
    }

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
            setTimeout(() => {
                try {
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

    async getMatterWifi(): Promise<MatterWifiResponse> {
        this.authorize()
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
        starts?: 'matter' | 'zigbee'
    ): T {
        this.authorize()
        return this.controller.commission(type, this.mode, apply, starts)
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

    async removeMember(memberId: string): Promise<void> {
        this.authorize()
        const members = this.controller.members
        const member = members.find((m) => m.id === memberId)
        if (!member) {
            throw new SignedRefusal('member_not_found', 'No such member', 404)
        }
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
        return this.controller.readRelease(this.mode)
    }

    async getLocalReleaseStatus(): Promise<LocalReleaseStatus> {
        this.authorize()
        return this.controller.readLocalRelease()
    }

    async restartService(service: string): Promise<RestartServiceResponse> {
        this.authorize()
        return this.controller.startServiceRestart(this.mode, service)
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

    async installOsRelease(): Promise<ApplyUpdateResponse> {
        this.authorize()
        return this.controller.startOsReleaseInstall(this.mode)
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

    private requireRelayCoverage(): void {
        if (this.mode !== 'relay' || this.controller.relayCovered) return
        this.controller.relayRefusals += 1
        throw new ApiError(
            RELAY_PLAN_REQUIRED_ERROR_CODE,
            `${REMOTE_ACCESS_NEEDS_PLAN}.`
        )
    }

    private authorize(): void {
        this.requireRelayCoverage()
        if (this.failed || !this.reachable()) {
            throw new ApiError('network_error', 'Network Error')
        }
        const id = this.accessClientId
        this.controller.presentedAccessClientIds.push(id)
        if (id === null) {
            throw new ApiError('not_paired', 'No keys for this Home')
        }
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

const LEVEL_OF_STATUS: Record<ServiceStatus, ServiceReport['level']> = {
    up: 'ok',
    degraded: 'warning',
    down: 'critical',
}

export function fakeServiceReport({
    status = 'up',
    ...report
}: Pick<ServiceReport, 'service'> & Partial<ServiceReport>): ServiceReport {
    return {
        status,
        level: LEVEL_OF_STATUS[status],
        since: '2026-11-30T12:00:00Z',
        restartable: false,
        latestRestart: null,
        gaveUp: false,
        ...report,
    }
}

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
            osVersion: '0.2.0',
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
        ].map((service) => fakeServiceReport({ service, since })),
        zigbeeCoordinator: 'found',
        trustworthyTime: true,
        replaced: false,
    }
}

const NOT_RESTARTED_BY_HAND: ReadonlySet<string> = new Set([
    'core',
    'postgresql',
    'wifi',
    'restarter',
    'relayLink',
    'convexLink',
])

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

export function fakeBackupFile(header: {
    controllerId: string
    keyGeneration?: number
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
export { fakeHomePlan, fakePlanOverview } from './fake-plans.ts'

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
