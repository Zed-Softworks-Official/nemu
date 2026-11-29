// Signed Invitation projections (ADR-0005, NEM-135). The Controller is the
// only Invitation authority: an Invitation is its pending Member. Each time
// the Controller creates, revokes or accepts one, it signs a projection and
// publishes it through its outbox. Convex keeps the latest one per
// Invitation and lists the pending ones to the invitee by email, so the
// invitee's app can say "accept this at home". Twin of Core's
// `relay_crypto::invitation`.

import { z } from 'zod'

import {
    b64urlDecodeLength,
    b64urlEncode,
    lvCat,
    u64be,
    utf8Encode,
} from './bytes.ts'
import { ProjectionError } from './projection.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

const INVITATION_LABEL = utf8Encode('nemu-invitation-v1')
const MAX_ID_BYTES = 256
const MAX_EMAIL_BYTES = 320

const id = z
    .string()
    .min(1)
    .refine((value) => utf8Encode(value).length <= MAX_ID_BYTES)
const safeUint = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
/** Normalized as the Controller stores it: trimmed and lowercase. */
const email = z
    .string()
    .refine(
        (value) =>
            utf8Encode(value).length <= MAX_EMAIL_BYTES &&
            value === value.trim().toLowerCase() &&
            /^[^@\s]+@[^@\s]+$/.test(value)
    )

export const invitationStateSchema = z.enum(['pending', 'revoked', 'accepted'])
export type InvitationState = z.infer<typeof invitationStateSchema>

export const invitationProjectionSchema = z.strictObject({
    /** The Home, named by its Controller. */
    controllerId: id,
    identityEpoch: safeUint,
    /** The Controller's pending Member ID. */
    invitationId: id,
    email,
    state: invitationStateSchema,
    /** Grows with every Invitation change this Controller publishes. */
    sequence: safeUint,
})
export type InvitationProjection = z.infer<typeof invitationProjectionSchema>

export const signedInvitationProjectionSchema = z.strictObject({
    projection: invitationProjectionSchema,
    signature: z.string(),
})
export type SignedInvitationProjection = z.infer<
    typeof signedInvitationProjectionSchema
>

/** The bytes the Controller signs. */
export function encodeInvitationProjection(
    projection: InvitationProjection
): Uint8Array {
    return lvCat(
        INVITATION_LABEL,
        utf8Encode(projection.controllerId),
        u64be(projection.identityEpoch),
        utf8Encode(projection.invitationId),
        utf8Encode(projection.email),
        utf8Encode(projection.state),
        u64be(projection.sequence)
    )
}

export async function signInvitationProjection(
    projection: InvitationProjection,
    controllerSigner: Ed25519Signer
): Promise<SignedInvitationProjection> {
    const parsed = invitationProjectionSchema.parse(projection)
    const signature = await controllerSigner.sign(
        encodeInvitationProjection(parsed)
    )
    return { projection: parsed, signature: b64urlEncode(signature) }
}

/**
 * Verifies an untrusted Invitation projection against the Controller's ID
 * and its registered Ed25519 key. Strict verification. Throws a
 * `ProjectionError` with the same codes as Membership projections.
 */
export function verifyInvitationProjection(
    signed: unknown,
    controllerId: string,
    controllerSigningKey: Uint8Array
): InvitationProjection {
    const parsed = signedInvitationProjectionSchema.safeParse(signed)
    if (!parsed.success) throw new ProjectionError('malformed')
    const signature = b64urlDecodeLength(parsed.data.signature, 64)
    if (signature === null) throw new ProjectionError('malformed')
    const { projection } = parsed.data
    if (
        !ed25519Verify(
            controllerSigningKey,
            encodeInvitationProjection(projection),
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
