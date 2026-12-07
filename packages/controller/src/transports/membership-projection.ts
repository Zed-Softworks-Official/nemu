import {
    type MembershipProjection,
    verifyMembershipProjection,
} from '@nemu/protocol/relay-crypto'
import type { AccessClientEnrollment } from '../access-client-keys.ts'

export async function readMembershipProjection(
    fetch: () => Promise<unknown>,
    enrollment: AccessClientEnrollment
): Promise<MembershipProjection | null> {
    let signed: unknown
    try {
        signed = await fetch()
    } catch {
        return null
    }
    if (signed === null || signed === undefined) return null
    let projection: MembershipProjection
    try {
        projection = verifyMembershipProjection(
            signed,
            enrollment.controllerId,
            enrollment.controllerSigningKey
        )
    } catch {
        return null
    }
    if (projection.membershipId !== enrollment.membershipId) return null
    return projection
}

export function epochFromProjection(
    enrollment: AccessClientEnrollment,
    projection: MembershipProjection
): AccessClientEnrollment | null {
    const current = enrollment.identityEpoch ?? 1
    if (projection.identityEpoch <= current) return null
    return { ...enrollment, identityEpoch: projection.identityEpoch }
}
