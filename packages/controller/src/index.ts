export type { CapabilityView } from '@nemu/protocol'
export {
    applyAccessClientApproval,
    approvalDecisionError,
    formatRequestedAt,
    pendingAccessClientApprovals,
} from './access-client-approvals.ts'
export type {
    AccessClientEnrollment,
    AccessClientKeyStore,
    AccessClientKeys,
    AccessClientRecord,
    AccessClientSecretStorage,
    PairAgainReason,
    PendingAccessClientKeys,
    StagedAccessClientKeyStore,
} from './access-client-keys.ts'
export {
    accessAlreadyRemoved,
    accessClientKeysFromSecrets,
    createMemoryAccessClientKeyStore,
    createSecretAccessClientKeyStore,
    PAIR_AGAIN_ERROR_CODES,
    pairAgainReason,
    SignedRefusal,
    stageAccessClientKeys,
} from './access-client-keys.ts'
export type {
    AccessClientPairing,
    AccessClientPairingOptions,
    AccessClientPairingState,
    PairingFailureReason,
    PairingHome,
    PairingMethod,
} from './access-client-pairing.ts'
export { createAccessClientPairing } from './access-client-pairing.ts'
export {
    type AttentionDismissalStore,
    attentionBannerText,
    attentionItemKey,
    createMemoryAttentionDismissalStore,
    keptDismissals,
    MAX_ATTENTION_DISMISSALS,
    textAttentionDismissalStore,
} from './attention-banners.ts'
export { useAutomationAttention } from './automation-attention.ts'
export {
    type BackupKey,
    type BackupKeyStore,
    type BackupKeySync,
    createMemoryBackupKeyStore,
    createSecretBackupKeyStore,
    syncBackupKey,
} from './backup-key.ts'
export {
    BACKUP_KEY_CHANGED,
    type BackupActions,
    type BackupEntry,
    type BackupKeySeenStore,
    type BackupsOverview,
    backupActionsOver,
    backupKeyChangedSinceSeen,
    CLOUD_BACKUP_NEEDS_PLAN,
    type CloudBackupNotice,
    type CloudBackupPlanState,
    type CloudBackupSource,
    type CloudBackupStorage,
    cloudBackupNotices,
    cloudBackupPlanState,
    cloudBackupStorage,
    createMemoryBackupKeySeenStore,
    deleteCloudBackup,
    downloadCloudBackup,
    isLastCloudBackup,
    lastBackupSummary,
    loadBackups,
    OLD_FILES_KEEP_OLD_KEY,
    PAIR_AGAIN_AFTER_RESTORE,
    restoreDroppedThisClient,
    retentionLabel,
} from './backups.ts'
export type {
    ChannelHandoffGrant,
    ChannelHandoffOffer,
} from './channel-handoff.ts'
export {
    channelHandoffGrantSchema,
    channelHandoffOfferSchema,
    collectChannelHandoff,
    createChannelHandoffOffer,
} from './channel-handoff.ts'
export type { ControllerOnYourNetwork } from './claim-discovery.ts'
export {
    claimLinkControllerId,
    controllersOnYourNetwork,
} from './claim-discovery.ts'
export {
    type CloudBackup,
    type CloudBackupApi,
    type CloudBackupConvex,
    type CloudBackupGrant,
    cloudBackupKeyFor,
    type HomeCloudBackups,
    type OwnedHomeCloudBackups,
    type RestoreCloudBackupInput,
    type RestoreHomeFromCloudInput,
    restoreCloudBackup,
    restoreHomeFromCloudBackup,
} from './cloud-backups.ts'
export {
    listRestorableCloudBackups,
    type OwnedHomeRestoreResult,
    type RecoveryKeyNeed,
    type RestorableCloudBackup,
    type RestoreOwnedCloudBackupInput,
    restoreHomeFromOwnedCloudBackup,
} from './cloud-home-restore.ts'
export {
    answerFromError,
    answerFromResult,
    COMMAND_OUTCOME_LABEL,
    CONNECTION_LOST_MESSAGE,
    type CommandAnswer,
    type CommandFinalFailure,
    type CommandProgress,
    type CommandStatus,
    commandStatus,
    UNCONFIRMED_MESSAGE,
} from './command-outcome.ts'
export {
    CONFIRMATION_WINDOW_MS,
    type CommandRequest,
    type CommandTracker,
    isInFlight,
    type TrackedCommand,
    useCommandTracker,
} from './command-tracker.ts'
export {
    COMMISSIONING_STEP_LABELS,
    commissioningFailedStepLabel,
    commissioningFailureGuidance,
} from './commissioning-progress.ts'
export type {
    ControllerConnectionOptions,
    ControllerConnectors,
    ControllerUnreachable,
    HomeNetworkReach,
    PairingLoss,
} from './connection.ts'
export { ControllerConnection, isUnreachable } from './connection.ts'
export * from './copy.ts'
export {
    hexFromHue,
    hueFromHex,
    MAX_HUE,
    normalizeHex,
} from './device-color.ts'
export {
    type ColorControl,
    commandRequest,
    controlsForDevice,
    type DeviceChange,
    type DeviceControl,
    type LevelControl,
    powerControl,
    type ToggleControl,
} from './device-controls.ts'
export { type DeviceKind, deviceKind, deviceKindLabel } from './device-kind.ts'
export {
    capabilitiesForDevice,
    type DeviceBattery,
    type DeviceReading,
    deviceBattery,
    deviceDetails,
    noReadingsText,
    readingText,
    stateReadingsForDevice,
} from './device-readings.ts'
export { type DeviceOutlet, deviceOutlets } from './device-state.ts'
export {
    deviceStatus,
    isAnyOn,
    isLit,
    powerInStatus,
} from './device-summary.ts'
export {
    hostWithPort,
    identifyController,
    readUpdaterStatusAt,
} from './discovery.ts'
export type {
    FollowedUpdate,
    LastSeenUpdate,
    OsUpdateOwnerDetails,
    UpdateOwnerDetails,
} from './followed-update.ts'
export {
    lastSeenUpdateSchema,
    OS_UPDATE_SILENCE_LIMIT_MS,
    UPDATE_SILENCE_LIMIT_MS,
} from './followed-update.ts'
export {
    type BackupFileHeader,
    type BackupTransferProgress,
    backupKeyFor,
    type HomeRestoreResult,
    isAnotherControllersBackup,
    needsRestoreKey,
    needsRetirementConfirmation,
    newerReleaseToInstall,
    type OpenHomeRestoreLink,
    type RestoreBackupFileInput,
    type RestoreHomeInput,
    type RestoreKey,
    readBackupHeader,
    restoreBackupFile,
    restoreHomeOverLocalLink,
    type SavedLocalBackup,
    saveLocalBackup,
    type WaitForOutcomeOptions,
} from './home-backups.ts'
export { useKnownCapabilities } from './known-capabilities.ts'
export {
    pairOverLocalLink,
    recoverOverLocalLink,
} from './local-link-pairing.ts'
export type {
    LocalPairingProgress,
    LocalPairingStep,
    PairLocallyInput,
} from './local-pairing.ts'
export { PAIRING_CANCELLED_ERROR_CODE } from './local-pairing.ts'
export { type MatterCodeReading, readMatterCode } from './matter-code.ts'
export type { PairWithRecoveryKeyInput } from './pairing.ts'
export {
    INVALID_GRANT_ERROR_CODE,
    INVALID_RECOVERY_KEY_ERROR_CODE,
    PAIRING_TOKEN_TEMPLATE,
    SIGNED_OUT_ERROR_CODE,
    WRONG_HOME_ERROR_CODE,
} from './pairing.ts'
export type {
    ControllerProviderProps,
    DevicePairingPhase,
    MatterPairingStep,
    PairingKind,
} from './provider.tsx'
export {
    ControllerProvider,
    useAccessClientApprovalDecisions,
    useAccessClientApprovals,
    useCapabilityState,
    useController,
    useControllerFeature,
    useControllerSession,
    useDevicePairing,
    useDevices,
} from './provider.tsx'
export {
    createMemoryRelayCounter,
    createWebRelayCounter,
    type RelayCounter,
    type WebRelayCounterOptions,
} from './relay-counter.ts'
export { sortRooms } from './rooms.ts'
export {
    clearRememberedControllerId,
    getRememberedControllerId,
    setRememberedControllerId,
    webAttentionDismissalStore,
    webBackupKeySeenStore,
    webFallbackDismissalStore,
    webUpdateMemoryStore,
} from './storage.ts'
export type { LocalLinkOptions } from './transports/local-link.ts'
export { LocalLink } from './transports/local-link.ts'
export type {
    LocalLinkSetup,
    LocalLinkSetupApi,
    OpenWebRtcLinkOptions,
    OpenWebSocketLinkOptions,
} from './transports/local-link-open.ts'
export {
    convexLocalLinkSetup,
    LOCAL_LINK_PORT,
    localLinkUrl,
    openWebRtcLink,
    openWebSocketLink,
} from './transports/local-link-open.ts'
export type { RelayApi, RelayTransportOptions } from './transports/relay.ts'
export { RelayTransport } from './transports/relay.ts'
export type {
    ControllerTransport,
    ServiceLogTail,
    ServiceLogTailListener,
} from './transports/types.ts'
export type { UpdateMemoryStore } from './update-follower.ts'
export {
    createMemoryUpdateMemoryStore,
    UPDATE_POLL_MS,
} from './update-follower.ts'
export type {
    AccessClientKeyDatabase,
    PersistentStorage,
    WebAccessClientKeyStoreOptions,
} from './web-access-client-keys.ts'
export {
    createWebAccessClientKeyStore,
    openIndexedDbKeyDatabase,
    UNSUPPORTED_BROWSER_ERROR_CODE,
} from './web-access-client-keys.ts'
