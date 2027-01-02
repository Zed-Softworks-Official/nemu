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
    ControllerNetwork,
    ControllerWifiNetwork,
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
    JoinControllerWifiRequest,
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
    RestartServiceResponse,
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
    UpdateWindow,
} from '@nemu/protocol'

export interface ControllerTransport {
    readonly mode: 'lan' | 'relay'
    connect(): Promise<void>
    disconnect(): void
    getDevices(): Promise<Device[]>
    sendCommand(cmd: DeviceCommand): Promise<CommandResult>
    queryHistory(query: HistoryQuery): Promise<HistoryQueryRead>
    getHomeMeterDesignation(): Promise<HomeMeterDesignation | null>
    designateHomeMeter(
        selection: HomeMeterDesignationSelection
    ): Promise<HomeMeterDesignation>
    subscribeEvents(cb: (event: DeviceEvent) => void): () => void
    requestCapabilitySnapshot?(): void | Promise<void>
    onBackgroundError?(cb: (error: unknown) => void): () => void
    onClosed?(cb: () => void): () => void
    permitJoin?(seconds: number): Promise<PermitJoinResponse>
    commissionMatter?(request: CommissionRequest): Promise<CommissionResponse>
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
    renameDevice?(request: RenameDeviceRequest): Promise<Device>
    assignRoom?(request: AssignRoomRequest): Promise<Device>
    removeDevice?(deviceId: string): Promise<void>
    renameRoom?(request: RenameRoomRequest): Promise<Room>
    getMembers?(): Promise<HouseholdMember[]>
    inviteMember?(email: string): Promise<HouseholdMember>
    removeMember?(memberId: string): Promise<void>
    setMemberRole?(
        memberId: string,
        role: MembershipRole
    ): Promise<HouseholdMember>
    getBackupKey?(): Promise<BackupKeyReply>
    replaceRecoveryKey?(): Promise<string>
    listBackups?(): Promise<BackupList>
    deleteLocalBackup?(backupId: string): Promise<void>
    saveLocalBackup?(): Promise<{ downloadId: string }>
    readLocalBackup?(
        downloadId: string,
        offset: number
    ): Promise<LocalBackupPiece>
    beginRestore?(request: BeginRestoreRequest): Promise<RestoreUpload>
    uploadRestorePiece?(piece: RestorePiece): Promise<RestorePieceAnswer>
    getRestoreOutcome?(): Promise<RestoreOutcome | null>
    getCloudBackupStatus?(): Promise<CloudBackupStatus>
    setCloudBackup?(on: boolean): Promise<CloudBackupStatus>
    setCloudBackupTime?(time: string): Promise<CloudBackupStatus>
    backUpNow?(): Promise<CloudBackupStatus>
    restoreCloudBackup?(
        request: RestoreCloudBackupRequest
    ): Promise<CloudRestoreProgress | null>
    getCloudRestoreProgress?(): Promise<CloudRestoreProgress | null>
    getUpdateWindow?(): Promise<UpdateWindow>
    setUpdateWindow?(window: UpdateWindow): Promise<UpdateWindow>
    getControllerNetwork?(): Promise<ControllerNetwork>
    listControllerWifiNetworks?(): Promise<ControllerWifiNetwork[]>
    joinControllerWifi?(
        request: JoinControllerWifiRequest
    ): Promise<ControllerNetwork>
    confirmControllerWifi?(changeId: string): Promise<ControllerNetwork>
    forgetControllerWifi?(): Promise<ControllerNetwork>
    listAccessClients?(): Promise<AccessClient[]>
    revokeAccessClient?(accessClientId: string): Promise<void>
    listAccessClientApprovals?(): Promise<AccessClientApproval[]>
    decideAccessClientApproval?(
        approvalId: string,
        decision: AccessClientApprovalDecision
    ): Promise<AccessClientApproval>
    approveChannelHandoff?(
        handoff: Omit<ChannelHandoffRequest, 'type'>
    ): Promise<ApprovedChannelHandoff>
    revokeCurrentAccessClient?(): Promise<void>
    leaveHome?(): Promise<void>
    getReleaseStatus?(): Promise<UpdateStatusResponse>
    getLocalReleaseStatus?(): Promise<LocalReleaseStatus>
    openUpdaterLink?(offer: string): Promise<unknown>
    getSession?(): Promise<SessionResponse>
    installRelease?(platformVersion?: string): Promise<ApplyUpdateResponse>
    rollbackRelease?(): Promise<ApplyUpdateResponse>
    installOsRelease?(): Promise<ApplyUpdateResponse>
    switchReleaseChannel?(
        channel: ReleaseChannel
    ): Promise<SwitchReleaseChannelResponse>
    getSystemStatus?(): Promise<SystemStatus>
    getHealthTrend?(since?: string): Promise<HealthTrendPage>
    getServiceLog?(request: ServiceLogRequest): Promise<ServiceLogSnapshot>
    tailServiceLog?(
        request: ServiceLogRequest,
        listener: ServiceLogTailListener
    ): Promise<ServiceLogTail>
    restartService?(service: string): Promise<RestartServiceResponse>
    listAutomations?(): Promise<AutomationSummary[]>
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
    runAutomationNow?(automationId: string): Promise<AutomationRun>
    listAutomationRuns?(
        automationId: string,
        page?: { cursor?: string; limit?: number }
    ): Promise<AutomationRunsPage>
    getAutomationAttention?(): Promise<AutomationAttention>
    getHomeTimezone?(): Promise<HomeTimezone>
    setHomeTimezone?(timezone: string): Promise<HomeTimezone>
    getHomeLocation?(): Promise<HomeLocation | null>
    setHomeLocation?(location: HomeLocation): Promise<HomeLocation>
    clearHomeLocation?(): Promise<void>
}

export type ServiceLogTailListener = {
    onLine(line: string): void
    onEnd(reason: ServiceLogTailEndReason): void
}

export type ServiceLogTail = {
    snapshot: ServiceLogSnapshot
    close(): void
}
