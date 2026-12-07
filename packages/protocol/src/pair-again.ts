import { z } from 'zod'

export const NOT_PAIRED_ERROR_CODE = 'not_paired'
export const BEARER_TOKEN_RETIRED_ERROR_CODE = 'bearer_token_retired'
export const UNKNOWN_ACCESS_CLIENT_ERROR_CODE = 'unknown_access_client'
export const TOMBSTONED_ACCESS_CLIENT_ERROR_CODE = 'tombstoned_access_client'
export const MEMBERSHIP_ENDED_ERROR_CODE = 'membership_ended'

export const PAIR_AGAIN_ERROR_CODES = [
    NOT_PAIRED_ERROR_CODE,
    BEARER_TOKEN_RETIRED_ERROR_CODE,
    UNKNOWN_ACCESS_CLIENT_ERROR_CODE,
    TOMBSTONED_ACCESS_CLIENT_ERROR_CODE,
    MEMBERSHIP_ENDED_ERROR_CODE,
] as const

export const pairAgainReasonSchema = z.enum(PAIR_AGAIN_ERROR_CODES)
export type PairAgainReason = z.infer<typeof pairAgainReasonSchema>

export function isPairAgainReason(value: unknown): value is PairAgainReason {
    return pairAgainReasonSchema.safeParse(value).success
}

export function keysRefused(reason: PairAgainReason): boolean {
    return (
        reason !== NOT_PAIRED_ERROR_CODE &&
        reason !== BEARER_TOKEN_RETIRED_ERROR_CODE
    )
}
