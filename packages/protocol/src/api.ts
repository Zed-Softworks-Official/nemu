import { z } from 'zod'
import { parseDeviceList, roomSchema } from './device.ts'

export const apiErrorBodySchema = z.object({
    error: z.object({
        code: z.string(),
        message: z.string(),
        /** Structured context about the error, when the Controller sends any. */
        details: z.unknown().optional(),
    }),
})
export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>

export class ApiError extends Error {
    readonly code: string
    readonly status?: number
    /** Structured context from the Controller, when it sends any. */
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

/** The client holds no connection to the Home, so nothing was sent. */
export const NOT_CONNECTED_ERROR_CODE = 'not_connected'

/** Core refuses a new Command with this while an Update holds maintenance. */
export const MAINTENANCE_ERROR_CODE = 'maintenance'

/** This device is not connected to the Relay, whatever the Controller does. */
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
    lanHostname: z.string().optional(),
    /** Whether the Controller accepts a First-Owner claim now. Never who claimed it. */
    claimable: z.boolean().optional(),
})
export type RegisteredIdentity = z.infer<typeof registeredIdentitySchema>

/**
 * A Controller that has not yet registered with Nemu cloud shows neither its
 * ID nor a Claim window (ADR-0041): it is still connecting.
 */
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
    /** Matter pairing code: `MT:…` QR payload or 11/21-digit manual code. */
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

/** `patchDevice`: a Device patch, addressed by its Device ID. */
export const patchDeviceMessageSchema = devicePatchSchema
    .extend({ type: z.literal('patchDevice'), deviceId: z.string().min(1) })
    .refine(changesSomething, { message: 'name or roomId is required' })

export const renameDeviceRequestSchema = z.object({
    deviceId: z.string().min(1),
    name: z.string().trim().min(1).max(255),
})
export type RenameDeviceRequest = z.infer<typeof renameDeviceRequestSchema>

/**
 * Assign a Device, or one of its Components, to a Room. `roomId: null`
 * clears the assignment; a Component then inherits its Device's Room.
 */
export const assignRoomRequestSchema = z.object({
    deviceId: z.string().min(1),
    componentId: z.string().trim().min(1).max(255).optional(),
    roomId: z.string().min(1).nullable(),
})
export type AssignRoomRequest = z.infer<typeof assignRoomRequestSchema>

/**
 * Delete a Room and move its Devices, and the Components explicitly assigned
 * to it, to a destination in one step. `destinationRoomId` is required:
 * another Room's ID, or `null` for No Room. LAN sends this as the body of
 * `DELETE /api/rooms/:id`.
 */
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

// Recovery Key pairing with CPace (ADR-0037, NEM-126); every other pairing
// is a signed run (ADR-0039, `local-pairing.ts`). Bytes are base64url
// without padding. The Recovery Key itself never goes over the wire.

/** What a CPace run is keyed by. A start without one is a signed run. */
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
})
export type StartPairingResponse = z.infer<typeof startPairingResponseSchema>

export const pairingExchangeRequestSchema = z.object({
    ya: z.string(),
    adA: z.string(),
    clientLabel: z.string(),
    /** The `nemu-pairing` token. The Controller takes the Account from it. */
    pairingToken: z.string().min(1),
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
    /** Controller-signed Access grant (EdDSA JWS). */
    grant: z.string(),
})
export type PairingConfirmResponse = z.infer<
    typeof pairingConfirmResponseSchema
>

export const localSessionChallengeResponseSchema = z.object({
    nonce: z.string(),
})
export type LocalSessionChallengeResponse = z.infer<
    typeof localSessionChallengeResponseSchema
>

export const openLocalSessionRequestSchema = z.object({
    accessClientId: z.string(),
    nonce: z.string(),
    signature: z.string(),
    /**
     * The Access Client's fresh 32-byte nonce (base64url). A refusal that
     * means "pair again" is signed over it (`relay-crypto` `LanRefusal`).
     */
    clientNonce: z.string(),
})
export type OpenLocalSessionRequest = z.infer<
    typeof openLocalSessionRequestSchema
>

export const openLocalSessionResponseSchema = z.object({
    session: z.string(),
    expiresInSeconds: z.number().int().positive(),
})
export type OpenLocalSessionResponse = z.infer<
    typeof openLocalSessionResponseSchema
>

/** One Access Client of the Home. `id` is its Access Client ID. */
export const accessClientSchema = z.object({
    id: z.string(),
    label: z.string(),
    createdAt: z.string(),
    lastSeenAt: z.string().nullable(),
    userId: z.string().nullable().optional(),
})
export type AccessClient = z.infer<typeof accessClientSchema>

/** `GET /api/access-clients`. */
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

/** The caller's Membership role. Clients use it only to decide what to show. */
export const sessionRoleSchema = z.enum(['owner', 'member'])
export type SessionRole = z.infer<typeof sessionRoleSchema>

/** `GET /api/session`, and the body of the Relay `session` reply. */
export const sessionResponseSchema = z.object({ role: sessionRoleSchema })
export type SessionResponse = z.infer<typeof sessionResponseSchema>

export const releaseChannelSchema = z.enum(['stable', 'canary'])
export type ReleaseChannel = z.infer<typeof releaseChannelSchema>

/** The Release the Home could install, from the signed channel manifest. */
export const availableReleaseSchema = z.object({
    platformVersion: z.string(),
    /** Plain text. Absent when the Release was published without notes. */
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

/**
 * Progress through one step, in that step's unit: bytes copied or restored,
 * services recreated, or seconds of the 60-second health check.
 */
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

/** The Update the Controller is running. Versions and reason are Owner-only. */
export const updateSchema = z.object({
    kind: updateKindSchema,
    steps: z.array(updateStepSchema),
    step: updateStepSchema,
    stepProgress: stepProgressSchema,
    /** True while a rollback could not finish and is waiting for a retry. */
    stuck: z.boolean(),
    targetPlatformVersion: z.string().optional(),
    previousPlatformVersion: z.string().optional(),
    reason: rollbackReasonSchema.optional().catch(undefined),
})
export type Update = z.infer<typeof updateSchema>

/** How the last Update ended. The version and reason are Owner-only. */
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
    /** Absent from Controllers that predate it, or when none is newer. */
    availableRelease: availableReleaseSchema.nullish(),
    maintenanceMode: z.boolean(),
    rollbackSnapshotAvailable: z.boolean(),
    rollbackStuck: z.boolean(),
    /**
     * The Update running now. Absent when none runs, from Controllers that
     * predate it, or when this client cannot read it: all mean unknown.
     */
    update: updateSchema.optional().catch(undefined),
    /** How the last Update ended, until the next starts. Absent means unknown. */
    lastUpdateResult: updateResultSchema.optional().catch(undefined),
})

/**
 * The body of the Updater's unauthenticated LAN Update status (ADR-0043):
 * plain HTTP on 6369 for the app, and the browser's Updater link (ADR-0044).
 * It carries no Platform version, reason or Home data: the copying steps'
 * progress is a percentage, out of 100, not bytes.
 */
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
    /**
     * The Release the Owner confirmed. The Controller installs no other one.
     * Older Controllers ignore it.
     */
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
