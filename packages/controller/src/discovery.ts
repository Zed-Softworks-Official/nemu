import {
    ApiError,
    type IdentifyResponse,
    identifyResponseSchema,
    type LanUpdateStatus,
    lanUpdateStatusSchema,
} from '@nemu/protocol'

/** The Updater's plain-HTTP Update status port (ADR-0043, ADR-0044). */
const UPDATER_STATUS_PORT = 6369

/** `host:port`, with an IPv6 address in brackets. */
export function hostWithPort(host: string, port: number): string {
    const bracketed = host.includes(':') ? `[${host}]` : host
    return `${bracketed}:${port}`
}

/** GETs JSON at `url`, as `network_error` or `timeout` when it fails. */
async function getJson(url: string, timeoutMs: number): Promise<unknown> {
    let response: Response
    try {
        response = await fetch(url, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
        })
    } catch (error) {
        if (error instanceof DOMException && error.name === 'TimeoutError') {
            throw new ApiError('timeout', 'Request timed out')
        }
        throw new ApiError('network_error', 'Network error')
    }
    if (!response.ok) {
        throw new ApiError(
            'http_error',
            `HTTP ${response.status}`,
            response.status
        )
    }
    return await response.json()
}

/** Who answers Core's unauthenticated `identify` at `baseUrl`. */
export async function identifyController(
    baseUrl: string,
    timeoutMs = 3_000
): Promise<IdentifyResponse> {
    const url = `${baseUrl.replace(/\/$/, '')}/api/identify`
    return identifyResponseSchema.parse(await getJson(url, timeoutMs))
}

/**
 * The Updater's Update status over plain HTTP on 6369 at `host`, for the
 * app, which has no Updater link.
 */
export async function readUpdaterStatusAt(
    host: string,
    { port = UPDATER_STATUS_PORT, timeoutMs = 2_000 } = {}
): Promise<LanUpdateStatus> {
    const url = `http://${hostWithPort(host, port)}/`
    return lanUpdateStatusSchema.parse(await getJson(url, timeoutMs))
}
