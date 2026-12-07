import type { LocalAddress } from '~/lib/local-link-reach'

export const NEMU_MDNS_SERVICE = 'nemu'

export type MdnsService = {
    name: string
    hostName: string
    addresses: string[]
    port: number
    txt: Record<string, string>
}

export type LanBrowser = (options?: {
    signal?: AbortSignal
}) => Promise<LocalAddress[]>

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
        return require('@inthepocket/react-native-service-discovery') as ServiceDiscovery
    } catch {
        return null
    }
}

export function serviceAddresses(service: MdnsService): LocalAddress[] {
    const hosts = [
        ...service.addresses.filter((address) =>
            /^\d{1,3}(\.\d{1,3}){3}$/.test(address)
        ),
        service.hostName.replace(/\.$/, ''),
    ].filter(Boolean)
    const controllerId = service.txt?.controllerId
    return hosts.map((host) =>
        controllerId ? { host, controllerId } : { host }
    )
}

export const browseMdns: LanBrowser = async (options) => {
    const discovery = loadServiceDiscovery()
    if (!discovery || options?.signal?.aborted) return []

    const found: LocalAddress[] = []
    const listener = discovery.addEventListener('serviceFound', (service) => {
        for (const address of serviceAddresses(service)) {
            if (!found.some((known) => known.host === address.host)) {
                found.push(address)
            }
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
    } finally {
        listener.remove()
        await discovery.stopSearch(NEMU_MDNS_SERVICE).catch(() => {})
    }
    return found
}
