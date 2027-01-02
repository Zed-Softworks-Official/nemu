import type { LocalAddress } from '~/lib/local-link-reach'

export const NEMU_MDNS_SERVICE = 'nemu'

export type MdnsService = {
    name: string
    hostName: string
    addresses: string[]
    port: number
    txt: Record<string, string>
}

export type LanBrowserOptions = {
    signal?: AbortSignal
    controllerId?: string
}

export type LanBrowser = (
    options?: LanBrowserOptions
) => Promise<LocalAddress[]>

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

    const { signal, controllerId } = options ?? {}
    const found: LocalAddress[] = []
    let finish = () => {}
    const finished = new Promise<void>((resolve) => {
        finish = resolve
    })
    const listener = discovery.addEventListener('serviceFound', (service) => {
        const addresses = serviceAddresses(service)
        for (const address of addresses) {
            if (!found.some((known) => known.host === address.host)) {
                found.push(address)
            }
        }
        if (
            controllerId &&
            addresses.some((address) => address.controllerId === controllerId)
        ) {
            finish()
        }
    })
    signal?.addEventListener('abort', finish)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        await discovery.startSearch(NEMU_MDNS_SERVICE)
        timer = setTimeout(finish, BROWSE_WINDOW_MS)
        await finished
    } catch {
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        listener.remove()
        await discovery.stopSearch(NEMU_MDNS_SERVICE).catch(() => {})
    }
    return found
}
