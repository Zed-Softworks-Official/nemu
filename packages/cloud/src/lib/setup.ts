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

/** Core's Claim window length; a reported window never outlasts it. */
export const CLAIM_WINDOW_MS = 30 * MINUTE

/**
 * The public network an HTTP request came from: an IPv4 address, or an IPv6
 * address's /64 prefix, since each device on a home IPv6 network has its own
 * address. Null when the request carries no usable address.
 *
 * Convex's edge appends the address it accepted the connection from to
 * `X-Forwarded-For`, so the right-most entry is the one a caller can't write.
 */
export function requestPublicNetwork(req: Request): string | null {
    const forwardedFor = req.headers.get('X-Forwarded-For') ?? ''
    const last = forwardedFor.split(',').at(-1)?.trim() ?? ''
    return publicNetworkOf(last)
}

function publicNetworkOf(address: string): string | null {
    const ipv4 = parseIpv4(address.replace(/^::ffff:/i, ''))
    if (ipv4) return ipv4
    const hextets = parseIpv6(address)
    if (!hextets) return null
    return `${hextets.slice(0, 4).join(':')}::/64`
}

function parseIpv4(address: string): string | null {
    const octets = address.split('.')
    if (octets.length !== 4) return null
    const values = octets.map((octet) =>
        /^\d{1,3}$/.test(octet) ? Number(octet) : Number.NaN
    )
    if (values.some((value) => !(value >= 0 && value <= 255))) return null
    return values.join('.')
}

function parseIpv6(address: string): string[] | null {
    const halves = address.toLowerCase().split('::')
    if (halves.length > 2) return null
    const groups = (part: string | undefined) => (part ? part.split(':') : [])
    const head = groups(halves[0])
    const tail = groups(halves[1])
    const missing = 8 - head.length - tail.length
    if (halves.length === 1 ? missing !== 0 : missing < 1) return null
    const hextets = [...head, ...Array(missing).fill('0'), ...tail]
    if (!hextets.every((hextet) => /^[0-9a-f]{1,4}$/.test(hextet))) return null
    return hextets.map((hextet) => Number.parseInt(hextet, 16).toString(16))
}
