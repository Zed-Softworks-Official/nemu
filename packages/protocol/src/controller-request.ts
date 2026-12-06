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
    serviceLogTailPushSchemas,
    serviceLogTailReplySchemas,
    serviceLogTailRequestSchemas,
} from './service-log.ts'
import { systemStatusSchema } from './system-status.ts'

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

/** Device and Room setup. Same requests and outcomes as LAN (ADR-0023). */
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

/**
 * Commissioning (ADR-0034). Starting Matter commissioning and reading or
 * saving Matter Wi-Fi carry pairing codes and Wi-Fi credentials, so the
 * Controller runs them only on a Local link until NEM-98 lifts ADR-0034's
 * interim limit. Cancelling Matter carries neither, so a commissioning
 * started on a Local link can still be stopped over the Relay.
 */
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

/**
 * One Controller request, as a sealed request's plaintext (`JSON.stringify`
 * of it, encrypted to the Controller), the same on a Local link and over
 * the Relay. The clear header carries the requestId; nothing else is in the
 * clear (ADR-0001, ADR-0044).
 */
export const controllerRequestSchema = z.union([
    ...setupRequestSchemas,
    ...commissioningRequestSchemas,
    relayCommandMessageSchema,
    z.object({ type: z.literal('getDevices') }),
    z.object({ type: z.literal('getRooms') }),
    z.object({ type: z.literal('listMembers') }),
    z.object({ type: z.literal('inviteMember'), email: z.string() }),
    z.object({ type: z.literal('removeMember'), memberId: z.string() }),
    /** The Home's Access Clients, by Access Client ID. */
    z.object({ type: z.literal('listAccessClients') }),
    /** Revokes one Access Client by its Access Client ID. */
    z.object({
        type: z.literal('revokeAccessClient'),
        accessClientId: z.string(),
    }),
    /** Access Client revocation: only the calling Access Client loses access. */
    z.object({ type: z.literal('revokeCurrent') }),
    /** Access Client approval (ADR-0039): list and decide over Relay. */
    ...accessClientApprovalRelayRequestSchemas,
    /** Channel handoff (ADR-0046): on a Local link or over Relay. */
    channelHandoffRequestSchema,
    /** Leaving a Home: ends the caller's own Membership. */
    z.object({ type: z.literal('leaveHome') }),
    z.object({ type: z.literal('getCapabilitySnapshot') }),
    /**
     * Registers a capability watch. Its pushes are sealed with the key this
     * request exports. `renews` names the watch it replaces, so each tab
     * holds one live watch.
     */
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
    /** Older Controllers answer `unsupported_action`. */
    z.object({ type: z.literal('localReleaseStatus') }),
    applyUpdateRequestSchema.extend({ type: z.literal('installRelease') }),
    z.object({ type: z.literal('rollbackRelease') }),
    z.object({
        type: z.literal('switchReleaseChannel'),
        channel: releaseChannelSchema,
    }),
    /** A browser's offer for its Updater link (ADR-0044); Local link only. */
    z.object({ type: z.literal('openUpdaterLink'), offer: z.string() }),
    z.object({ type: z.literal('getSession') }),
    z.object({ type: z.literal('getSystemStatus') }),
    z.object({
        type: z.literal('getHealthTrend'),
        since: z.string().optional(),
    }),
    serviceLogRequestSchema.extend({ type: z.literal('getServiceLog') }),
    ...serviceLogTailRequestSchemas,
    /** Automations, Home timezone and Home location (NEM-410). */
    ...automationRequestSchemas,
    /** The Backup key, the Recovery Key and Membership roles (NEM-461). */
    ...backupKeyRequestSchemas,
    /** Home backups: save, list, delete and restore (NEM-146). */
    ...homeBackupRequestSchemas,
])

export type ControllerRequest = z.infer<typeof controllerRequestSchema>

/**
 * Controller requests the Controller runs only on a Local link (ADR-0044),
 * as `LocalLinkOnly` in Core: Matter pairing codes and Wi-Fi credentials
 * (ADR-0034, until NEM-98), a Service log tail, which streams, the
 * Updater link, which needs a Local link to Core, a new Recovery Key,
 * which never goes through Convex (ADR-0050), and saving and restoring a
 * Home backup, whose file and key never do either. A client never seals
 * one for the Relay. The Backup key does travel over the Relay, sealed end
 * to end, so an Owner away from home stays current (ADR-0050).
 */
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
    ])

/** One reply, as a sealed response's plaintext. */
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
        type: z.literal('rollbackRelease'),
    }),
    switchReleaseChannelResponseSchema.extend({
        type: z.literal('switchReleaseChannel'),
    }),
    /** The Updater's answer, signed by the Controller, which vouches for it. */
    signedLocalLinkAnswerSchema.extend({ type: z.literal('updaterLink') }),
    ...commissioningReplySchemas,
    sessionResponseSchema.extend({ type: z.literal('session') }),
    systemStatusSchema.extend({ type: z.literal('systemStatus') }),
    healthTrendPageSchema.extend({ type: z.literal('healthTrend') }),
    serviceLogSnapshotSchema.extend({
        type: z.literal('serviceLogSnapshot'),
    }),
    ...serviceLogTailReplySchemas,
    ...automationReplySchemas,
    backupKeyReplySchema,
    recoveryKeyReplySchema,
    ...homeBackupReplySchemas,
])
export type ControllerReply = z.infer<typeof controllerReplySchema>

/**
 * One push on a capability watch: its changes and snapshots, commissioning
 * progress, the approval requests its Access Client may decide, and
 * Automation changes and finished runs.
 */
export const capabilityWatchPushSchema = z.union([
    capabilityChangeEventSchema,
    capabilitySnapshotEventSchema,
    commissioningStepEventSchema,
    accessClientApprovalEventSchema,
    ...automationPushSchemas,
])
export type CapabilityWatchPush = z.infer<typeof capabilityWatchPushSchema>

/**
 * One push, as a sealed push's plaintext: on a capability watch, or on a
 * Service log tail. A push never answers a request, so it is not a reply.
 */
export const controllerPushSchema = z.union([
    ...capabilityWatchPushSchema.options,
    ...serviceLogTailPushSchemas,
])
export type ControllerPush = z.infer<typeof controllerPushSchema>
