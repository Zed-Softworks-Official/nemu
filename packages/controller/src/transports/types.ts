import type {
    AccessClient,
    AccessClientApproval,
    AccessClientApprovalDecision,
    ApplyUpdateResponse,
    ApprovedChannelHandoff,
    AssignRoomRequest,
    Automation,
    AutomationAttention,
    AutomationInput,
    AutomationRun,
    AutomationRunsPage,
    AutomationSummary,
    BackupKeyReply,
    BackupList,
    BeginRestoreRequest,
    ChannelHandoffRequest,
    CloudBackupStatus,
    CloudRestoreProgress,
    CommandResult,
    CommissionRequest,
    CommissionResponse,
    CreateRoomRequest,
    Device,
    DeviceCommand,
    DeviceEvent,
    DeviceStateFields,
    HealthTrendPage,
    HistoryQuery,
    HistoryQueryRead,
    HomeLocation,
    HomeMeterDesignation,
    HomeMeterDesignationSelection,
    HomeTimezone,
    HouseholdMember,
    LocalBackupPiece,
    LocalReleaseStatus,
    MatterWifiResponse,
    MembershipRole,
    PatchDeviceRequest,
    PatchOutletRequest,
    PatchRoomRequest,
    PermitJoinResponse,
    ReleaseChannel,
    RenameDeviceRequest,
    RenameRoomRequest,
    RestoreCloudBackupRequest,
    RestoreOutcome,
    RestorePiece,
    RestorePieceAnswer,
    RestoreUpload,
    Room,
    SaveMatterWifiRequest,
    ServiceLogRequest,
    ServiceLogSnapshot,
    ServiceLogTailEndReason,
    SessionResponse,
    SwitchReleaseChannelResponse,
    SystemStatus,
    UpdateStatusResponse,
} from '@nemu/protocol'

export interface ControllerTransport {
    /** `lan` on a Local link, `relay` over the Convex Relay. */
    readonly mode: 'lan' | 'relay'
    connect(): Promise<void>
    disconnect(): void
    getDevices(): Promise<Device[]>
    sendCommand(cmd: DeviceCommand): Promise<CommandResult>
    /**
     * Returns the active view only. Callers keep the result in memory;
     * this transport does not store the series.
     */
    queryHistory(query: HistoryQuery): Promise<HistoryQueryRead>
    /**
     * The current designation stays on the Controller. Callers hold only
     * the response for the active view.
     */
    getHomeMeterDesignation(): Promise<HomeMeterDesignation | null>
    designateHomeMeter(
        selection: HomeMeterDesignationSelection
    ): Promise<HomeMeterDesignation>
    subscribeEvents(cb: (event: DeviceEvent) => void): () => void
    requestCapabilitySnapshot?(): void | Promise<void>
    /** Fires when work the transport runs on its own, like a watch renewal, fails. */
    onBackgroundError?(cb: (error: unknown) => void): () => void
    /**
     * Fires once when the path under the transport is gone for good, like a
     * Local link Core closed. A Relay transport never fires it.
     */
    onClosed?(cb: () => void): () => void
    permitJoin?(seconds: number): Promise<PermitJoinResponse>
    /** Local link only, like Matter Wi-Fi (ADR-0034, ADR-0044). */
    commissionMatter?(request: CommissionRequest): Promise<CommissionResponse>
    /** Abort in-flight Matter commissioning. */
    cancelMatterCommission?(): Promise<CommissionResponse>
    getMatterWifi?(): Promise<MatterWifiResponse>
    saveMatterWifi?(request: SaveMatterWifiRequest): Promise<MatterWifiResponse>
    getRooms?(): Promise<Room[]>
    createRoom?(request: CreateRoomRequest): Promise<Room>
    patchRoom?(roomId: string, patch: PatchRoomRequest): Promise<Room>
    deleteRoom?(roomId: string, destinationRoomId: string | null): Promise<void>
    patchDevice?(deviceId: string, patch: PatchDeviceRequest): Promise<Device>
    patchOutlet?(
        deviceId: string,
        outletId: string,
        patch: PatchOutletRequest
    ): Promise<void>
    forgetDevice?(deviceId: string): Promise<void>
    /** Device and Room setup. Same requests and outcomes on every path. */
    renameDevice?(request: RenameDeviceRequest): Promise<Device>
    assignRoom?(request: AssignRoomRequest): Promise<Device>
    removeDevice?(deviceId: string): Promise<void>
    renameRoom?(request: RenameRoomRequest): Promise<Room>
    getMembers?(): Promise<HouseholdMember[]>
    inviteMember?(email: string): Promise<HouseholdMember>
    removeMember?(memberId: string): Promise<void>
    /** Owners only. Demoting an Owner makes the next Backup key generation. */
    setMemberRole?(
        memberId: string,
        role: MembershipRole
    ): Promise<HouseholdMember>
    /** Owners only, on a Local link (ADR-0050). */
    getBackupKey?(): Promise<BackupKeyReply>
    /** Owners only, on a Local link: the new Recovery Key, shown once. */
    replaceRecoveryKey?(): Promise<string>
    /** Owners only: the records of local Home backups (NEM-146). */
    listBackups?(): Promise<BackupList>
    deleteLocalBackup?(backupId: string): Promise<void>
    /** Owners only, on a Local link: starts a local backup to pull. */
    saveLocalBackup?(): Promise<{ downloadId: string }>
    readLocalBackup?(
        downloadId: string,
        offset: number
    ): Promise<LocalBackupPiece>
    /** Owners only, on a Local link, once the Owner confirms. */
    beginRestore?(request: BeginRestoreRequest): Promise<RestoreUpload>
    uploadRestorePiece?(piece: RestorePiece): Promise<RestorePieceAnswer>
    /** Owners only: how the last restore ended, or null. */
    getRestoreOutcome?(): Promise<RestoreOutcome | null>
    /** Owners only: Cloud backup's settings and Last backup (NEM-462). */
    getCloudBackupStatus?(): Promise<CloudBackupStatus>
    setCloudBackup?(on: boolean): Promise<CloudBackupStatus>
    setCloudBackupTime?(time: string): Promise<CloudBackupStatus>
    backUpNow?(): Promise<CloudBackupStatus>
    /** Owners only, on a Local link, once the Owner confirms. */
    restoreCloudBackup?(
        request: RestoreCloudBackupRequest
    ): Promise<CloudRestoreProgress | null>
    getCloudRestoreProgress?(): Promise<CloudRestoreProgress | null>
    /** The Home's Access Clients, by Access Client ID. */
    listAccessClients?(): Promise<AccessClient[]>
    revokeAccessClient?(accessClientId: string): Promise<void>
    /**
     * Pending Access Client approval requests the caller may decide (ADR-0039):
     * its own Membership's, or every Membership's for an Owner.
     */
    listAccessClientApprovals?(): Promise<AccessClientApproval[]>
    /** Approves or denies one request; returns it as decided. */
    decideAccessClientApproval?(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval>
    /**
     * Channel handoff (ADR-0046): pairs the other dashboard's new Access
     * Client for this Membership. Returns its grant and the Controller's
     * signed encryption key, unverified.
     */
    approveChannelHandoff?(
        handoff: Omit<ChannelHandoffRequest, 'type'>
    ): Promise<ApprovedChannelHandoff>
    /** Access Client revocation for the calling Access Client only. */
    revokeCurrentAccessClient?(): Promise<void>
    /** Leaving a Home: ends the caller's Membership and all its Access Clients. */
    leaveHome?(): Promise<void>
    getReleaseStatus?(): Promise<UpdateStatusResponse>
    getLocalReleaseStatus?(): Promise<LocalReleaseStatus>
    /**
     * Passes a browser's Updater link offer to Core, on a Local link only
     * (ADR-0044), and returns Core's signed answer, still unverified.
     */
    openUpdaterLink?(offer: string): Promise<unknown>
    getSession?(): Promise<SessionResponse>
    /** With `platformVersion`, no other Release is installed. */
    installRelease?(platformVersion?: string): Promise<ApplyUpdateResponse>
    rollbackRelease?(): Promise<ApplyUpdateResponse>
    switchReleaseChannel?(
        channel: ReleaseChannel
    ): Promise<SwitchReleaseChannelResponse>
    /** The same for every Membership (amended ADR-0006). */
    getSystemStatus?(): Promise<SystemStatus>
    /** The same for every Membership; `since` returns only newer points. */
    getHealthTrend?(since?: string): Promise<HealthTrendPage>
    /** Owners only; the same snapshot on every path. */
    getServiceLog?(request: ServiceLogRequest): Promise<ServiceLogSnapshot>
    /** Owners only, and Local link only: Relay has no tail. */
    tailServiceLog?(
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): Promise<ServiceLogTail>
    /**
     * Automations (NEM-410), for every Membership, on a Local link or over
     * Relay. Only on a Controller whose session announces `automations`.
     */
    listAutomations?(): Promise<AutomationSummary[]>
    /** What each Device reports and accepts. */
    listDeviceStateFields?(): Promise<DeviceStateFields[]>
    getAutomation?(automationId: string): Promise<Automation>
    createAutomation?(automation: AutomationInput): Promise<Automation>
    updateAutomation?(
        automationId: string,
        automation: AutomationInput
    ): Promise<Automation>
    deleteAutomation?(automationId: string): Promise<void>
    setAutomationEnabled?(
        automationId: string,
        enabled: boolean
    ): Promise<Automation>
    /** Answers once the run starts; the run-finished push follows. */
    runAutomationNow?(automationId: string): Promise<AutomationRun>
    /** Newest first. Pass `nextCursor` back as `cursor` for older runs. */
    listAutomationRuns?(
        automationId: string,
        page?: { cursor?: string; limit?: number }
    ): Promise<AutomationRunsPage>
    /** What needs attention for the caller's role. */
    getAutomationAttention?(): Promise<AutomationAttention>
    getHomeTimezone?(): Promise<HomeTimezone>
    /** Owners only. */
    setHomeTimezone?(timezone: string): Promise<HomeTimezone>
    getHomeLocation?(): Promise<HomeLocation | null>
    /** Owners only. Rounded to about 1 km before it is sent. */
    setHomeLocation?(location: HomeLocation): Promise<HomeLocation>
    /** Owners only. */
    clearHomeLocation?(): Promise<void>
}

/** Hears a Service log tail's appended lines, then its one end. */
export type ServiceLogTailListener = {
    onLine(line: string): void
    onEnd(reason: ServiceLogTailEndReason): void
}

/** A running Service log tail. `close` ends it with `closed`. */
export type ServiceLogTail = {
    snapshot: ServiceLogSnapshot
    close(): void
}
