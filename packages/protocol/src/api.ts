import { z } from 'zod'
import { parseDeviceList, roomSchema } from './device.ts'
import {
    sealedRecoveryTokenSchema,
    signedPairingStartSchema,
} from './relay-crypto/local-pairing.ts'

export const apiErrorBodySchema = z.object({
    error: z.object({
        code: z.string(),
        message: z.string(),
        details: z.unknown().optional(),
    }),
})
export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>

export class ApiError extends Error {
    readonly code: string
    readonly status?: number
    readonly details?: unknown

    constructor(
        code: string,
        message: string,
        status?: number,
        details?: unknown
    ) {
        super(message)
        this.name = 'ApiError'
        this.code = code
        this.status = status
        if (details !== undefined) this.details = details
    }
}

export const NOT_CONNECTED_ERROR_CODE = 'not_connected'

export const MAINTENANCE_ERROR_CODE = 'maintenance'

export const RELAY_DISCONNECTED_ERROR_CODE = 'relay_disconnected'

export const healthResponseSchema = z.object({
    status: z.string(),
})
export type HealthResponse = z.infer<typeof healthResponseSchema>

export const registeredIdentitySchema = z.object({
    registered: z.literal(true),
    controllerId: z.string(),
    name: z.string(),
    version: z.string().optional(),
    claimable: z.boolean().optional(),
})
export type RegisteredIdentity = z.infer<typeof registeredIdentitySchema>

export const identifyResponseSchema = z.discriminatedUnion('registered', [
    registeredIdentitySchema,
    z.object({
        registered: z.literal(false),
        name: z.string(),
        version: z.string().optional(),
    }),
])
export type IdentifyResponse = z.infer<typeof identifyResponseSchema>

export const devicesResponseSchema = z.object({
    devices: z.array(z.unknown()).transform((items) => parseDeviceList(items)),
})
export type DevicesResponse = z.infer<typeof devicesResponseSchema>

export const roomsResponseSchema = z.object({
    rooms: z.array(roomSchema),
})
export type RoomsResponse = z.infer<typeof roomsResponseSchema>

export const createRoomRequestSchema = z.object({
    name: z.string().trim().min(1),
    sortOrder: z.number().int().optional(),
})
export type CreateRoomRequest = z.infer<typeof createRoomRequestSchema>

export const patchRoomRequestSchema = z
    .object({
        name: z.string().trim().min(1).optional(),
        sortOrder: z.number().int().optional(),
    })
    .refine(
        (value) => value.name !== undefined || value.sortOrder !== undefined,
        { message: 'name or sortOrder is required' }
    )
export type PatchRoomRequest = z.infer<typeof patchRoomRequestSchema>

export const permitJoinRequestSchema = z.object({
    seconds: z.number().int().min(0).max(254),
})
export type PermitJoinRequest = z.infer<typeof permitJoinRequestSchema>

export const permitJoinResponseSchema = z.object({
    ok: z.boolean(),
    seconds: z.number().int().min(0).max(254),
})
export type PermitJoinResponse = z.infer<typeof permitJoinResponseSchema>

export const commissionRequestSchema = z.object({
    code: z.string().trim().min(1),
    wifiSsid: z.string().optional(),
    wifiPassword: z.string().optional(),
})
export type CommissionRequest = z.infer<typeof commissionRequestSchema>

export const commissionResponseSchema = z.object({
    ok: z.boolean(),
})
export type CommissionResponse = z.infer<typeof commissionResponseSchema>

export const matterWifiResponseSchema = z.object({
    configured: z.boolean(),
    networkName: z.string().optional(),
})
export type MatterWifiResponse = z.infer<typeof matterWifiResponseSchema>

export const saveMatterWifiRequestSchema = z.object({
    wifiSsid: z.string().trim().min(1).max(32),
    wifiPassword: z.string().max(64),
})
export type SaveMatterWifiRequest = z.infer<typeof saveMatterWifiRequestSchema>

const devicePatchSchema = z.object({
    name: z.string().trim().min(1).optional(),
    roomId: z.string().nullable().optional(),
})

const changesSomething = (patch: z.infer<typeof devicePatchSchema>) =>
    patch.name !== undefined || patch.roomId !== undefined

export const patchDeviceRequestSchema = devicePatchSchema.refine(
    changesSomething,
    { message: 'name or roomId is required' }
)
export type PatchDeviceRequest = z.infer<typeof patchDeviceRequestSchema>

export const patchDeviceMessageSchema = devicePatchSchema
    .extend({ type: z.literal('patchDevice'), deviceId: z.string().min(1) })
    .refine(changesSomething, { message: 'name or roomId is required' })

export const renameDeviceRequestSchema = z.object({
    deviceId: z.string().min(1),
    name: z.string().trim().min(1).max(255),
})
export type RenameDeviceRequest = z.infer<typeof renameDeviceRequestSchema>

export const assignRoomRequestSchema = z.object({
    deviceId: z.string().min(1),
    componentId: z.string().trim().min(1).max(255).optional(),
    roomId: z.string().min(1).nullable(),
})
export type AssignRoomRequest = z.infer<typeof assignRoomRequestSchema>

export const deleteRoomRequestSchema = z.object({
    destinationRoomId: z.string().min(1).nullable(),
})
export type DeleteRoomRequest = z.infer<typeof deleteRoomRequestSchema>

export const renameRoomRequestSchema = z.object({
    roomId: z.string().min(1),
    name: z.string().trim().min(1).max(255),
})
export type RenameRoomRequest = z.infer<typeof renameRoomRequestSchema>

export const patchOutletRequestSchema = z.object({
    name: z.string().trim().min(1),
})
export type PatchOutletRequest = z.infer<typeof patchOutletRequestSchema>

export const pairingSecretSchema = z.enum(['recoveryKey'])
export type PairingSecret = z.infer<typeof pairingSecretSchema>

export const startPairingRequestSchema = z.object({
    secret: pairingSecretSchema.optional(),
})
export type StartPairingRequest = z.infer<typeof startPairingRequestSchema>

export const startPairingResponseSchema = z.object({
    runId: z.string(),
    sid: z.string(),
    controllerId: z.string(),
    start: signedPairingStartSchema,
})
export type StartPairingResponse = z.infer<typeof startPairingResponseSchema>

export const pairingExchangeRequestSchema = z.object({
    ya: z.string(),
    adA: z.string(),
    clientLabel: z.string(),
    sealedToken: sealedRecoveryTokenSchema,
})
export type PairingExchangeRequest = z.infer<
    typeof pairingExchangeRequestSchema
>

export const pairingExchangeResponseSchema = z.object({
    yb: z.string(),
    adB: z.string(),
    tagB: z.string(),
})
export type PairingExchangeResponse = z.infer<
    typeof pairingExchangeResponseSchema
>

export const pairingConfirmRequestSchema = z.object({ tagA: z.string() })
export type PairingConfirmRequest = z.infer<typeof pairingConfirmRequestSchema>

export const pairingConfirmResponseSchema = z.object({
    controllerId: z.string(),
    accessClientId: z.string(),
    membershipId: z.string(),
    grant: z.string(),
})
export type PairingConfirmResponse = z.infer<
    typeof pairingConfirmResponseSchema
>

export const accessClientSchema = z.object({
    id: z.string(),
    label: z.string(),
    createdAt: z.string(),
    lastSeenAt: z.string().nullable(),
    userId: z.string().nullable().optional(),
})
export type AccessClient = z.infer<typeof accessClientSchema>

export const accessClientsResponseSchema = z.object({
    accessClients: z.array(accessClientSchema),
})
export type AccessClientsResponse = z.infer<typeof accessClientsResponseSchema>

export const householdMemberSchema = z.object({
    id: z.string(),
    userId: z.string().nullable(),
    email: z.string(),
    displayName: z.string().nullable(),
    role: z.enum(['owner', 'member']),
    status: z.enum(['pending', 'active']),
    createdAt: z.string(),
})
export type HouseholdMember = z.infer<typeof householdMemberSchema>

export const membersResponseSchema = z.object({
    members: z.array(householdMemberSchema),
})
export type MembersResponse = z.infer<typeof membersResponseSchema>

export const inviteMemberRequestSchema = z.object({
    email: z.string().trim().min(1),
})
export type InviteMemberRequest = z.infer<typeof inviteMemberRequestSchema>

export const sessionRoleSchema = z.enum(['owner', 'member'])
export type SessionRole = z.infer<typeof sessionRoleSchema>

export const CONTROLLER_FEATURES = ['automations'] as const
export type ControllerFeature = (typeof CONTROLLER_FEATURES)[number]

export const sessionResponseSchema = z.object({
    role: sessionRoleSchema,
    features: z.array(z.string()).default([]),
})
export type SessionResponse = z.infer<typeof sessionResponseSchema>

export const releaseChannelSchema = z.enum(['stable', 'canary'])
export type ReleaseChannel = z.infer<typeof releaseChannelSchema>

export const availableReleaseSchema = z.object({
    platformVersion: z.string(),
    releaseNotes: z.string().nullish(),
})
export type AvailableRelease = z.infer<typeof availableReleaseSchema>

export const updateKindSchema = z.enum(['install', 'rollback'])
export type UpdateKind = z.infer<typeof updateKindSchema>

export const updateStepSchema = z.enum([
    'preparing',
    'installing',
    'checkingHealth',
    'rollingBack',
])
export type UpdateStep = z.infer<typeof updateStepSchema>

export const stepProgressSchema = z.object({
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
})
export type StepProgress = z.infer<typeof stepProgressSchema>

export const rollbackReasonSchema = z.enum([
    'healthCheckFailed',
    'recreateFailed',
    'snapshotFailed',
    'ownerRequested',
    'commitFailed',
])
export type RollbackReason = z.infer<typeof rollbackReasonSchema>

export const updateSchema = z.object({
    kind: updateKindSchema,
    steps: z.array(updateStepSchema),
    step: updateStepSchema,
    stepProgress: stepProgressSchema,
    stuck: z.boolean(),
    targetPlatformVersion: z.string().optional(),
    previousPlatformVersion: z.string().optional(),
    reason: rollbackReasonSchema.optional().catch(undefined),
})
export type Update = z.infer<typeof updateSchema>

export const updateResultSchema = z.discriminatedUnion('outcome', [
    z.object({
        outcome: z.literal('installed'),
        platformVersion: z.string().optional(),
    }),
    z.object({
        outcome: z.literal('rolledBack'),
        reason: rollbackReasonSchema.optional().catch(undefined),
    }),
    z.object({ outcome: z.literal('rollbackStuck') }),
])
export type UpdateResult = z.infer<typeof updateResultSchema>

export const releaseStatusSchema = z.object({
    platformVersion: z.string(),
    channel: releaseChannelSchema,
    newerReleaseAvailable: z.boolean(),
    availableRelease: availableReleaseSchema.nullish(),
    maintenanceMode: z.boolean(),
    rollbackSnapshotAvailable: z.boolean(),
    rollbackStuck: z.boolean(),
    update: updateSchema.optional().catch(undefined),
    lastUpdateResult: updateResultSchema.optional().catch(undefined),
})

export const localReleaseStatusSchema = releaseStatusSchema.omit({
    newerReleaseAvailable: true,
    availableRelease: true,
})
export type LocalReleaseStatus = z.infer<typeof localReleaseStatusSchema>

export const lanUpdateStatusSchema = z.discriminatedUnion('updating', [
    z.object({
        updating: z.literal(true),
        kind: updateKindSchema,
        step: updateStepSchema,
        stepProgress: stepProgressSchema,
    }),
    z.object({
        updating: z.literal(false),
        kind: z.null(),
        step: z.null(),
        stepProgress: z.null(),
    }),
])
export type LanUpdateStatus = z.infer<typeof lanUpdateStatusSchema>

const legacyLanUpdateStatusSchema = z
    .object({
        currentVersion: z.string(),
        updateAvailable: z.boolean(),
        image: z.string().optional(),
    })
    .transform(
        (legacy): z.infer<typeof releaseStatusSchema> => ({
            platformVersion: legacy.currentVersion,
            channel: 'stable',
            newerReleaseAvailable: legacy.updateAvailable,
            maintenanceMode: false,
            rollbackSnapshotAvailable: false,
            rollbackStuck: false,
        })
    )

export const updateStatusResponseSchema = z.union([
    releaseStatusSchema,
    legacyLanUpdateStatusSchema,
])
export type UpdateStatusResponse = z.infer<typeof releaseStatusSchema>

export const applyUpdateRequestSchema = z.object({
    platformVersion: z.string().min(1).optional(),
})
export type ApplyUpdateRequest = z.infer<typeof applyUpdateRequestSchema>

export const applyUpdateResponseSchema = z.object({
    started: z.boolean(),
})
export type ApplyUpdateResponse = z.infer<typeof applyUpdateResponseSchema>

export const switchReleaseChannelRequestSchema = z.object({
    channel: releaseChannelSchema,
})
export type SwitchReleaseChannelRequest = z.infer<
    typeof switchReleaseChannelRequestSchema
>

export const switchReleaseChannelResponseSchema = z.object({
    channel: releaseChannelSchema,
    installed: z.boolean(),
})
export type SwitchReleaseChannelResponse = z.infer<
    typeof switchReleaseChannelResponseSchema
>
