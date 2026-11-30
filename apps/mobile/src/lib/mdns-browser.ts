/**
 * mDNS (DNS-SD) browsing for Controllers on this network.
 *
 * The native module ships only in development and store builds. Expo Go,
 * the web build and tests have no module, and browsing then finds nothing,
 * so discovery falls back to the fixed LAN candidates.
 */

/**
 * The DNS-SD service type a Controller advertises: `_nemu._tcp`, on its API
 * port. Keep it in step with `NSBonjourServices` in `app.json`.
 */
export const NEMU_MDNS_SERVICE = 'nemu'

/** One advertised service, as the native browser resolves it. */
export type MdnsService = {
    name: string
    hostName: string
    addresses: string[]
    port: number
    txt: Record<string, string>
}

/** Lists the LAN base URLs that answer mDNS within a short window. */
export type LanBrowser = (options?: {
    signal?: AbortSignal
}) => Promise<string[]>

const BROWSE_WINDOW_MS = 2_000

type ServiceDiscovery = {
    addEventListener: (
        event: 'serviceFound',
        listener: (service: MdnsService) => void
    ) => { remove: () => void }
    startSearch: (type: string) => Promise<void>
    stopSearch: (type: string) => Promise<void>
}

function loadServiceDiscovery(): ServiceDiscovery | null {
    try {
        // Loaded lazily: importing it throws where the module is not linked.
        return require('@inthepocket/react-native-service-discovery') as ServiceDiscovery
    } catch {
        return null
    }
}

/**
 * The base URLs one service can be reached at: each IPv4 address first,
 * then its host name. The phone speaks plain HTTP on the LAN, as it does to
 * `nemu.local`, and pins the Controller's keys during pairing.
 */
export function serviceUrls(service: MdnsService): string[] {
    if (!Number.isInteger(service.port) || service.port <= 0) return []
    const hosts = [
        ...service.addresses.filter((address) =>
            /^\d{1,3}(\.\d{1,3}){3}$/.test(address)
        ),
        service.hostName.replace(/\.$/, ''),
    ].filter(Boolean)
    return hosts.map((host) => `http://${host}:${service.port}`)
}

/** Browses `_nemu._tcp` with the native module, or finds nothing without it. */
export const browseMdns: LanBrowser = async (options) => {
    const discovery = loadServiceDiscovery()
    if (!discovery || options?.signal?.aborted) return []

    const urls: string[] = []
    const found = discovery.addEventListener('serviceFound', (service) => {
        for (const url of serviceUrls(service)) {
            if (!urls.includes(url)) urls.push(url)
        }
    })
    try {
        await discovery.startSearch(NEMU_MDNS_SERVICE)
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, BROWSE_WINDOW_MS)
            options?.signal?.addEventListener('abort', () => {
                clearTimeout(timer)
                resolve()
            })
        })
    } catch {
        // No local network permission, or the browser failed to start.
    } finally {
        found.remove()
        await discovery.stopSearch(NEMU_MDNS_SERVICE).catch(() => {})
    }
    return urls
}
