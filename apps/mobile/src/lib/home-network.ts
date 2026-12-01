import type { HomeNetworkReach } from '@nemu/controller'
import * as ExpoNetwork from 'expo-network'
import { NetworkStateType } from 'expo-network'

export type NetworkReader = Pick<
    typeof ExpoNetwork,
    'getNetworkStateAsync' | 'getIpAddressAsync' | 'addNetworkStateListener'
>

/**
 * The subnet this phone last reached each Home's Controller from, so a
 * restarted app can still tell. Forgetting a Home clears its entry.
 */
export type HomeSubnetStore = {
    get(controllerId: string): string | null
    set(controllerId: string, subnet: string): void
    clear(controllerId: string): void
}

/**
 * Whether this phone is on the Home network. The phone only knows the
 * Controller by host name, so it remembers its own subnet from the last
 * time it reached the Controller over LAN, per Home in `subnets`, and
 * compares against that. Without an active Home it can't tell.
 */
export type HomeNetwork = {
    /** Call while the Controller answers over LAN. */
    remember: () => Promise<void>
    /** Calls `listener` whenever the phone's network changes; returns the unsubscribe. */
    onChange: (listener: () => void) => () => void
    check: () => Promise<HomeNetworkReach>
}

const LOCAL_TYPES = new Set([NetworkStateType.WIFI, NetworkStateType.ETHERNET])
const OFF_LAN_TYPES = new Set([
    NetworkStateType.NONE,
    NetworkStateType.CELLULAR,
    NetworkStateType.BLUETOOTH,
    NetworkStateType.WIMAX,
])

export function createHomeNetwork(
    subnets: HomeSubnetStore,
    controllerId: string | null,
    network: NetworkReader = ExpoNetwork
): HomeNetwork {
    const localLan = async (): Promise<LocalLan> => {
        const { type, isConnected } = await network.getNetworkStateAsync()
        if (isConnected === false || (type && OFF_LAN_TYPES.has(type))) {
            return 'off'
        }
        if (!type || !LOCAL_TYPES.has(type)) return 'unknown'
        const subnet = ipv4Subnet(await network.getIpAddressAsync())
        return subnet ? { subnet } : 'unknown'
    }

    return {
        async remember() {
            const lan = await localLan()
            if (controllerId && typeof lan === 'object') {
                subnets.set(controllerId, lan.subnet)
            }
        },
        onChange(listener) {
            const subscription = network.addNetworkStateListener(() =>
                listener()
            )
            return () => subscription.remove()
        },
        async check() {
            const lan = await localLan()
            if (lan === 'off') return 'unreached'
            const homeSubnet = controllerId ? subnets.get(controllerId) : null
            if (lan === 'unknown' || homeSubnet === null) return 'unknown'
            return lan.subnet === homeSubnet ? 'reached' : 'unreached'
        },
    }
}

/** The LAN this phone is on, `off` when on none, `unknown` when it can't tell. */
type LocalLan = { subnet: string } | 'off' | 'unknown'

/** The /24 an IPv4 address is on, which is what most home routers hand out. */
function ipv4Subnet(address: string): string | null {
    const octets = address.split('.')
    if (octets.length !== 4 || address === '0.0.0.0') return null
    if (!octets.every((octet) => /^\d{1,3}$/.test(octet))) return null
    return octets.slice(0, 3).join('.')
}
