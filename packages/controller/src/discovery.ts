import {
    type HealthResponse,
    healthResponseSchema,
    type IdentifyResponse,
    identifyResponseSchema,
    type LanUpdateStatus,
    lanUpdateStatusSchema,
} from '@nemu/protocol'
import { createControllerHttp } from './http.ts'
import {
    isLoopbackHostname,
    isMixedContentUrl,
    isSecureDocument,
} from './mixedContent.ts'
import { getRememberedBaseUrl } from './storage.ts'

export const DEFAULT_LAN_CANDIDATES = [
    'http://nemu.local:6368',
    'http://localhost:6368',
] as const

export const DEFAULT_HTTPS_LAN_CANDIDATES = [
    'https://nemu.local:6368',
    'https://localhost:6368',
] as const

export const TLS_TRUST_URL = 'https://nemu.local:6368/'
export const TLS_TRUSTED_MESSAGE = 'nemu-tls-trusted'

export function buildTlsTrustUrl(
    controllerBase?: string,
    returnTo?: string
): string {
    let url: URL
    try {
        url = new URL(controllerBase?.trim() || TLS_TRUST_URL)
        if (url.protocol === 'http:') url.protocol = 'https:'
        url.pathname = '/'
        url.search = ''
        url.hash = ''
    } catch {
        url = new URL(TLS_TRUST_URL)
    }
    if (returnTo) {
        url.searchParams.set('next', returnTo)
    }
    return url.toString()
}

export type ProbeResult = {
    baseUrl: string
    health: HealthResponse
}

export function upgradeToHttps(url: string): string | null {
    try {
        const parsed = new URL(url)
        if (parsed.protocol === 'https:') {
            return parsed.toString().replace(/\/$/, '')
        }
        if (parsed.protocol !== 'http:') return null
        parsed.protocol = 'https:'
        return parsed.toString().replace(/\/$/, '')
    } catch {
        return null
    }
}

/**
 * HTTPS-first on secure pages (app.nemu.sh) so LAN WebSockets can use wss://.
 * Loopback HTTP stays available because browsers exempt it from mixed content.
 */
export function isLanControllerOrigin(origin: string): boolean {
    try {
        const url = new URL(origin)
        const host = url.hostname
        return (
            host === 'nemu.local' ||
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host.endsWith('.lan.nemu.sh') ||
            /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
        )
    } catch {
        return false
    }
}

/** True for an IPv4 address in 10/8, 172.16/12 or 192.168/16. */
function isPrivateLanIpv4(host: string): boolean {
    const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (!match) return false
    const [a, b] = [Number(match[1]), Number(match[2])]
    return (
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
    )
}

/**
 * The Controller a claim link from the installer names
 * (`/setup?controller=<Controller URL>`), or null when the link is not a
 * Controller on this network. Only https to an issued `lan.nemu.sh`
 * hostname, `nemu.local` or a private LAN IP counts, and only its origin is
 * kept, so the link can never send the browser anywhere else.
 */
export function claimLinkController(link: string | null): string | null {
    if (!link) return null
    let url: URL
    try {
        url = new URL(link.trim())
    } catch {
        return null
    }
    if (url.protocol !== 'https:' || url.username || url.password) return null
    const host = url.hostname
    const lan =
        (host.endsWith('.lan.nemu.sh') &&
            host.length > '.lan.nemu.sh'.length) ||
        host === 'nemu.local' ||
        isPrivateLanIpv4(host)
    return lan ? url.origin : null
}

export function lanUrlsFromHostnames(
    hostnames: Array<string | null | undefined>
): string[] {
    const urls: string[] = []
    for (const hostname of hostnames) {
        if (!hostname) continue
        const host = hostname.replace(/^https?:\/\//, '').replace(/\/$/, '')
        if (!host) continue
        urls.push(`https://${host}:6368`)
    }
    return urls
}

function isIssuedLanUrl(url: string): boolean {
    try {
        return new URL(url).hostname.endsWith('.lan.nemu.sh')
    } catch {
        return false
    }
}

/** Self-signed `nemu.local` probes flip the app.nemu.sh padlock to Not Secure. */
export function isSelfSignedLanUrl(url: string): boolean {
    try {
        return new URL(url).hostname === 'nemu.local'
    } catch {
        return false
    }
}

/** True when this tab is the local dashboard (`localhost:3001`), not app.nemu.sh. */
export function isLocalDevDashboard(): boolean {
    // React Native defines `window` without `location`.
    const hostname = globalThis.window?.location?.hostname
    if (typeof hostname !== 'string') return false
    return isLoopbackHostname(hostname)
}

export function isLoopbackControllerUrl(url: string): boolean {
    try {
        return isLoopbackHostname(new URL(url).hostname)
    } catch {
        return false
    }
}

const LOCAL_DEV_CANDIDATES = [
    'http://localhost:6368',
    'http://127.0.0.1:6368',
    'https://localhost:6368',
    'https://127.0.0.1:6368',
] as const

export function lanDiscoveryCandidates(extra: string[] = []): string[] {
    const httpsFirst = isSecureDocument()
    const localDev = isLocalDevDashboard()
    // Self-signed nemu.local probes flip the app.nemu.sh padlock to Not Secure.
    // Once Convex has issued a LAN hostname, skip that fallback on HTTPS pages.
    const hasIssuedLan = extra.some(isIssuedLanUrl)
    const builtIn = httpsFirst
        ? hasIssuedLan
            ? ['http://localhost:6368']
            : [...DEFAULT_HTTPS_LAN_CANDIDATES, 'http://localhost:6368']
        : [...DEFAULT_LAN_CANDIDATES, ...DEFAULT_HTTPS_LAN_CANDIDATES]

    const ordered: string[] = []
    const push = (url: string) => {
        const normalized = url.replace(/\/$/, '')
        if (!ordered.includes(normalized)) ordered.push(normalized)
    }

    // Local `pnpm dev` must not lose to a Pi advertising nemu.local / lan.nemu.sh.
    if (localDev) {
        for (const url of LOCAL_DEV_CANDIDATES) push(url)
    }

    for (const url of extra) {
        if (httpsFirst) {
            const https = upgradeToHttps(url)
            if (https) push(https)
        }
        if (!httpsFirst || !isMixedContentUrl(url)) {
            push(url)
        }
    }
    for (const url of builtIn) {
        push(url)
    }
    return ordered
}

export async function probeController(
    baseUrl: string,
    timeoutMs = 2_000
): Promise<ProbeResult> {
    const http = createControllerHttp(baseUrl, { timeoutMs })
    const { data } = await http.get('/api/health')
    const health = healthResponseSchema.parse(data)
    return { baseUrl: baseUrl.replace(/\/$/, ''), health }
}

export async function identifyController(
    baseUrl: string,
    timeoutMs = 3_000
): Promise<IdentifyResponse> {
    const http = createControllerHttp(baseUrl, { timeoutMs })
    const { data } = await http.get('/api/identify')
    return identifyResponseSchema.parse(data)
}

/**
 * Probe remembered address first, then well-known LAN candidates.
 * Returns the first reachable base URL, or null if none respond.
 */
export async function discoverController(
    candidates?: string[],
    remembered: string | null = getRememberedBaseUrl()
): Promise<ProbeResult | null> {
    const ordered: string[] = []
    const extras = candidates ?? lanDiscoveryCandidates()
    const skipRemembered =
        (Boolean(remembered) &&
            isSecureDocument() &&
            extras.some(isIssuedLanUrl) &&
            isSelfSignedLanUrl(remembered ?? '')) ||
        (isLocalDevDashboard() &&
            Boolean(remembered) &&
            !isLoopbackControllerUrl(remembered ?? ''))
    if (remembered && !skipRemembered) {
        if (isSecureDocument()) {
            const https = upgradeToHttps(remembered)
            if (https) ordered.push(https)
        }
        if (!isMixedContentUrl(remembered) && !ordered.includes(remembered)) {
            ordered.push(remembered)
        }
    }
    for (const candidate of extras) {
        if (!ordered.includes(candidate)) ordered.push(candidate)
    }

    for (const baseUrl of ordered) {
        try {
            return await probeController(baseUrl)
        } catch {
            // try next candidate
        }
    }
    return null
}

/**
 * The Updater's LAN Update status endpoint on the host of a Controller base
 * URL: always HTTPS, on port 6369 (ADR-0043).
 */
export function lanUpdateStatusUrl(baseUrl: string): string | null {
    try {
        return `https://${new URL(baseUrl).hostname}:6369`
    } catch {
        return null
    }
}

/** Asks the Updater, without credentials, whether an Update runs. */
export async function probeLanUpdateStatus(
    url: string,
    timeoutMs = 2_000
): Promise<LanUpdateStatus> {
    const http = createControllerHttp(url, { timeoutMs })
    const { data } = await http.get('/')
    return lanUpdateStatusSchema.parse(data)
}
