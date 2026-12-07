import { z } from 'zod'

import {
    b64urlDecodeLength,
    b64urlEncode,
    lvCat,
    u64be,
    utf8Encode,
} from './bytes.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

const PROJECTION_LABEL = utf8Encode('nemu-membership-routing-v3')
const MAX_ID_BYTES = 256
export const MAX_ROUTED_ACCESS_CLIENTS = 64

const id = z
    .string()
    .min(1)
    .refine((value) => utf8Encode(value).length <= MAX_ID_BYTES)
const safeUint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

export const membershipRoutingStateSchema = z.enum(['active', 'ended'])
export type MembershipRoutingState = z.infer<
    typeof membershipRoutingStateSchema
>

export const membershipRoutingRoleSchema = z.enum(['owner', 'member'])
export type MembershipRoutingRole = z.infer<typeof membershipRoutingRoleSchema>

export const membershipProjectionSchema = z
    .strictObject({
        controllerId: id,
        identityEpoch: safeUint.min(1),
        membershipId: id,
        accountId: id,
        state: membershipRoutingStateSchema,
        role: membershipRoutingRoleSchema,
        sequence: safeUint.min(1),
        accessClientIds: z.array(id).max(MAX_ROUTED_ACCESS_CLIENTS),
    })
    .refine(
        (projection) =>
            projection.state === 'active' ||
            projection.accessClientIds.length === 0,
        'An ended Membership names no Access Clients'
    )
export type MembershipProjection = z.infer<typeof membershipProjectionSchema>

export const signedMembershipProjectionSchema = z.strictObject({
    projection: membershipProjectionSchema,
    signature: z.string(),
})
export type SignedMembershipProjection = z.infer<
    typeof signedMembershipProjectionSchema
>

export type ProjectionRejection =
    | 'malformed'
    | 'bad_signature'
    | 'wrong_controller'

export class ProjectionError extends Error {
    readonly code: ProjectionRejection

    constructor(code: ProjectionRejection) {
        super(code)
        this.name = 'ProjectionError'
        this.code = code
    }
}

export function encodeMembershipProjection(
    projection: MembershipProjection
): Uint8Array {
    return lvCat(
        PROJECTION_LABEL,
        utf8Encode(projection.controllerId),
        u64be(projection.identityEpoch),
        utf8Encode(projection.membershipId),
        utf8Encode(projection.accountId),
        utf8Encode(projection.state),
        utf8Encode(projection.role),
        u64be(projection.sequence),
        lvCat(...projection.accessClientIds.map(utf8Encode))
    )
}

export async function signMembershipProjection(
    projection: MembershipProjection,
    controllerSigner: Ed25519Signer
): Promise<SignedMembershipProjection> {
    const parsed = membershipProjectionSchema.parse(projection)
    const signature = await controllerSigner.sign(
        encodeMembershipProjection(parsed)
    )
    return { projection: parsed, signature: b64urlEncode(signature) }
}

export function verifyMembershipProjection(
    signed: unknown,
    controllerId: string,
    controllerSigningKey: Uint8Array
): MembershipProjection {
    const parsed = signedMembershipProjectionSchema.safeParse(signed)
    if (!parsed.success) throw new ProjectionError('malformed')
    const signature = b64urlDecodeLength(parsed.data.signature, 64)
    if (signature === null) throw new ProjectionError('malformed')
    const { projection } = parsed.data
    if (
        !ed25519Verify(
            controllerSigningKey,
            encodeMembershipProjection(projection),
            signature
        )
    ) {
        throw new ProjectionError('bad_signature')
    }
    if (projection.controllerId !== controllerId) {
        throw new ProjectionError('wrong_controller')
    }
    return projection
}

export function supersedesProjection(
    candidate: Pick<MembershipProjection, 'identityEpoch' | 'sequence'>,
    current: Pick<MembershipProjection, 'identityEpoch' | 'sequence'> | null
): boolean {
    if (current === null) return true
    if (candidate.identityEpoch !== current.identityEpoch) {
        return candidate.identityEpoch > current.identityEpoch
    }
    return candidate.sequence > current.sequence
}
