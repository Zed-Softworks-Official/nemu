import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter'
import { components } from '../functions/_generated/api'
import { codedError } from './errors'

/** How long a connection-setup offer and its answer stay in Convex. */
export const SETUP_TTL_MS = 2 * MINUTE

/** An SDP offer or a signed answer is a few KB; this leaves headroom. */
export const MAX_SETUP_CHARS = 16 * 1024

export const SETUP_ACCOUNT_LIMIT = {
    kind: 'token bucket',
    rate: 20,
    period: MINUTE,
    capacity: 10,
} as const

export const SETUP_CONTROLLER_LIMIT = {
    kind: 'token bucket',
    rate: 60,
    period: MINUTE,
    capacity: 20,
} as const

export const setupRateLimiter = new RateLimiter(components.rateLimiter, {
    setupPerAccount: SETUP_ACCOUNT_LIMIT,
    setupPerController: SETUP_CONTROLLER_LIMIT,
})

export type SetupErrorCode =
    | 'malformed'
    | 'unknown_controller'
    | 'not_found'
    | 'answered'

export function setupError(code: SetupErrorCode) {
    return codedError(code)
}

export function checkSetupText(text: string): string {
    if (text.length === 0 || text.length > MAX_SETUP_CHARS) {
        throw setupError('malformed')
    }
    return text
}
