import {
    ApiError,
    type IdentifyResponse,
    identifyResponseSchema,
    type LanUpdateStatus,
    lanUpdateStatusSchema,
} from '@nemu/protocol'

const UPDATER_STATUS_PORT = 6369

export function hostWithPort(host: string, port: number): string {
    const bracketed = host.includes(':') ? `[${host}]` : host
    return `${bracketed}:${port}`
}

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

export async function identifyController(
    baseUrl: string,
    timeoutMs = 3_000
): Promise<IdentifyResponse> {
    const url = `${baseUrl.replace(/\/$/, '')}/api/identify`
    return identifyResponseSchema.parse(await getJson(url, timeoutMs))
}

export async function readUpdaterStatusAt(
    host: string,
    { port = UPDATER_STATUS_PORT, timeoutMs = 2_000 } = {}
): Promise<LanUpdateStatus> {
    const url = `http://${hostWithPort(host, port)}/`
    return lanUpdateStatusSchema.parse(await getJson(url, timeoutMs))
}
