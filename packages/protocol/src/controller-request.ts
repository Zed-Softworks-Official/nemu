import { z } from 'zod'
import {
    accessClientSchema,
    applyUpdateRequestSchema,
    applyUpdateResponseSchema,
    assignRoomRequestSchema,
    commissionRequestSchema,
    commissionResponseSchema,
    createRoomRequestSchema,
    deleteRoomRequestSchema,
    householdMemberSchema,
    localReleaseStatusSchema,
    matterWifiResponseSchema,
    patchDeviceMessageSchema,
    patchOutletRequestSchema,
    permitJoinRequestSchema,
    permitJoinResponseSchema,
    releaseChannelSchema,
    releaseStatusSchema,
    renameDeviceRequestSchema,
    saveMatterWifiRequestSchema,
    sessionResponseSchema,
    switchReleaseChannelResponseSchema,
} from './api.ts'
import {
    automationPushSchemas,
    automationReplySchemas,
    automationRequestSchemas,
} from './automations.ts'
import {
    backupKeyReplySchema,
    backupKeyRequestSchemas,
    recoveryKeyReplySchema,
} from './backup-key.ts'
import {
    capabilityChangeEventSchema,
    capabilitySnapshotEventSchema,
} from './capability.ts'
import { commissioningStepEventSchema } from './commissioning-progress.ts'
import {
    controllerNetworkReplySchemas,
    controllerNetworkRequestSchemas,
} from './controller-network.ts'
import { deviceSchema, deviceStateSchema, roomSchema } from './device.ts'
import { healthTrendPageSchema } from './health-trend.ts'
import {
    designateHomeMeterMessageSchema,
    exportHistoryBackupMessageSchema,
    getHomeMeterDesignationMessageSchema,
    historyBackupRestoredSchema,
    historyBackupResultSchema,
    historyCursorMessageSchema,
    historyQueryMessageSchema,
    historyQueryRestartSchema,
    historyQueryResultSchema,
    homeMeterDesignationResultSchema,
    importHistoryBackupMessageSchema,
} from './history.ts'
import {
    homeBackupReplySchemas,
    homeBackupRequestSchemas,
} from './home-backups.ts'
import {
    accessClientApprovalEventSchema,
    accessClientApprovalRelayReplySchemas,
    accessClientApprovalRelayRequestSchemas,
    channelHandoffReplySchema,
    channelHandoffRequestSchema,
} from './local-pairing.ts'
import { signedLocalLinkAnswerSchema } from './relay-crypto/local-link-answer.ts'
import {
    serviceLogRequestSchema,
    serviceLogSnapshotSchema,
    serviceLogTailReplySchemas,
    serviceLogTailRequestSchemas,
} from './service-log.ts'
import {
    restartServiceRequestSchema,
    restartServiceResponseSchema,
} from './service-restart.ts'
import { systemStatusSchema } from './system-status.ts'
import {
    updateWindowReplySchema,
    updateWindowRequestSchemas,
} from './update-window.ts'

const relayCommandMessageSchema = z.object({
    type: z.literal('command'),
    deviceId: z.string(),
    payload: deviceStateSchema,
})

const relayCommandResultMessageSchema = z.object({
    type: z.literal('commandResult'),
    ok: z.boolean(),
    outcome: z.string().optional(),
    error: z
        .object({
            code: z.string(),
            message: z.string(),
            details: z.unknown().optional(),
        })
        .optional(),
})

const relaySnapshotMessageSchema = z.object({
    type: z.literal('snapshot'),
    devices: z.array(z.unknown()),
})

const setupRequestSchemas = [
    z.object({ type: z.literal('getDevice'), deviceId: z.string().min(1) }),
    patchDeviceMessageSchema,
    patchOutletRequestSchema.extend({
        type: z.literal('patchOutlet'),
        deviceId: z.string().min(1),
        outletId: z.string().trim().min(1),
    }),
    renameDeviceRequestSchema.extend({ type: z.literal('renameDevice') }),
    assignRoomRequestSchema.extend({ type: z.literal('assignRoom') }),
    z.object({ type: z.literal('removeDevice'), deviceId: z.string().min(1) }),
    createRoomRequestSchema.extend({ type: z.literal('createRoom') }),
    z.object({
        type: z.literal('updateRoom'),
        roomId: z.string().min(1),
        name: z.string().trim().min(1).max(255).optional(),
        sortOrder: z.number().int().optional(),
    }),
    deleteRoomRequestSchema.extend({
        type: z.literal('deleteRoom'),
        roomId: z.string().min(1),
    }),
] as const

const commissioningRequestSchemas = [
    commissionRequestSchema.extend({ type: z.literal('commissionMatter') }),
    z.object({ type: z.literal('getMatterWifi') }),
    saveMatterWifiRequestSchema.extend({ type: z.literal('saveMatterWifi') }),
    z.object({ type: z.literal('cancelMatterCommission') }),
    permitJoinRequestSchema.extend({ type: z.literal('permitJoin') }),
] as const

const commissioningReplySchemas = [
    commissionResponseSchema.extend({
        type: z.literal('commissionMatter'),
    }),
    matterWifiResponseSchema.extend({ type: z.literal('matterWifi') }),
    commissionResponseSchema.extend({
        type: z.literal('cancelMatterCommission'),
    }),
    permitJoinResponseSchema.extend({ type: z.literal('permitJoin') }),
] as const

export const controllerRequestSchema = z.union([
    ...setupRequestSchemas,
    ...commissioningRequestSchemas,
    relayCommandMessageSchema,
    z.object({ type: z.literal('getDevices') }),
    z.object({ type: z.literal('getRooms') }),
    z.object({ type: z.literal('listMembers') }),
    z.object({ type: z.literal('inviteMember'), email: z.string() }),
    z.object({ type: z.literal('removeMember'), memberId: z.string() }),
    z.object({ type: z.literal('listAccessClients') }),
    z.object({
        type: z.literal('revokeAccessClient'),
        accessClientId: z.string(),
    }),
    z.object({ type: z.literal('revokeCurrent') }),
    ...accessClientApprovalRelayRequestSchemas,
    channelHandoffRequestSchema,
    z.object({ type: z.literal('leaveHome') }),
    z.object({ type: z.literal('getCapabilitySnapshot') }),
    z.object({
        type: z.literal('watchCapabilityChanges'),
        renews: z.string().min(1).max(256).optional(),
    }),
    historyQueryMessageSchema,
    historyCursorMessageSchema,
    designateHomeMeterMessageSchema,
    getHomeMeterDesignationMessageSchema,
    exportHistoryBackupMessageSchema,
    importHistoryBackupMessageSchema,
    z.object({ type: z.literal('releaseStatus') }),
    z.object({ type: z.literal('localReleaseStatus') }),
    applyUpdateRequestSchema.extend({ type: z.literal('installRelease') }),
    z.object({ type: z.literal('installOsRelease') }),
    z.object({ type: z.literal('rollbackRelease') }),
    z.object({
        type: z.literal('switchReleaseChannel'),
        channel: releaseChannelSchema,
    }),
    z.object({ type: z.literal('openUpdaterLink'), offer: z.string() }),
    z.object({ type: z.literal('getSession') }),
    z.object({ type: z.literal('getSystemStatus') }),
    z.object({
        type: z.literal('getHealthTrend'),
        since: z.string().optional(),
    }),
    serviceLogRequestSchema.extend({ type: z.literal('getServiceLog') }),
    ...serviceLogTailRequestSchemas,
    restartServiceRequestSchema.extend({ type: z.literal('restartService') }),
    ...automationRequestSchemas,
    ...backupKeyRequestSchemas,
    ...homeBackupRequestSchemas,
    ...updateWindowRequestSchemas,
    ...controllerNetworkRequestSchemas,
])

export type ControllerRequest = z.infer<typeof controllerRequestSchema>

export const LOCAL_LINK_ONLY_REQUESTS: ReadonlySet<ControllerRequest['type']> =
    new Set<ControllerRequest['type']>([
        'commissionMatter',
        'getMatterWifi',
        'saveMatterWifi',
        'tailServiceLog',
        'openUpdaterLink',
        'replaceRecoveryKey',
        'saveLocalBackup',
        'readLocalBackup',
        'beginRestore',
        'uploadRestorePiece',
        'restoreCloudBackup',
        'listControllerWifiNetworks',
        'joinControllerWifi',
        'confirmControllerWifi',
        'forgetControllerWifi',
    ])

export const controllerReplySchema = z.union([
    relayCommandResultMessageSchema,
    relaySnapshotMessageSchema,
    z.object({
        type: z.literal('devices'),
        devices: z.array(z.unknown()),
    }),
    z.object({
        type: z.literal('rooms'),
        rooms: z.array(roomSchema),
    }),
    z.object({ type: z.literal('device'), device: deviceSchema }),
    z.object({ type: z.literal('room'), room: roomSchema }),
    z.object({
        type: z.literal('members'),
        members: z.array(householdMemberSchema),
    }),
    z.object({
        type: z.literal('member'),
        member: householdMemberSchema,
    }),
    z.object({
        type: z.literal('accessClients'),
        accessClients: z.array(accessClientSchema),
    }),
    ...accessClientApprovalRelayReplySchemas,
    channelHandoffReplySchema,
    capabilitySnapshotEventSchema,
    capabilityChangeEventSchema,
    z.object({ type: z.literal('capabilityWatchAck') }),
    historyQueryResultSchema,
    historyQueryRestartSchema,
    homeMeterDesignationResultSchema,
    historyBackupResultSchema,
    historyBackupRestoredSchema,
    releaseStatusSchema.extend({
        type: z.literal('releaseStatus'),
    }),
    localReleaseStatusSchema.extend({
        type: z.literal('localReleaseStatus'),
    }),
    applyUpdateResponseSchema.extend({
        type: z.literal('installRelease'),
    }),
    applyUpdateResponseSchema.extend({
        type: z.literal('installOsRelease'),
    }),
    applyUpdateResponseSchema.extend({
        type: z.literal('rollbackRelease'),
    }),
    switchReleaseChannelResponseSchema.extend({
        type: z.literal('switchReleaseChannel'),
    }),
    signedLocalLinkAnswerSchema.extend({ type: z.literal('updaterLink') }),
    ...commissioningReplySchemas,
    sessionResponseSchema.extend({ type: z.literal('session') }),
    systemStatusSchema.extend({ type: z.literal('systemStatus') }),
    healthTrendPageSchema.extend({ type: z.literal('healthTrend') }),
    serviceLogSnapshotSchema.extend({
        type: z.literal('serviceLogSnapshot'),
    }),
    ...serviceLogTailReplySchemas,
    restartServiceResponseSchema.extend({
        type: z.literal('restartService'),
    }),
    ...automationReplySchemas,
    backupKeyReplySchema,
    recoveryKeyReplySchema,
    ...homeBackupReplySchemas,
    updateWindowReplySchema,
    ...controllerNetworkReplySchemas,
])
export type ControllerReply = z.infer<typeof controllerReplySchema>

export const capabilityWatchPushSchema = z.union([
    capabilityChangeEventSchema,
    capabilitySnapshotEventSchema,
    commissioningStepEventSchema,
    accessClientApprovalEventSchema,
    ...automationPushSchemas,
])
export type CapabilityWatchPush = z.infer<typeof capabilityWatchPushSchema>
