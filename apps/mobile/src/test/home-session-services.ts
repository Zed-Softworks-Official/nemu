import { type AccessClientKeyStore, LocalLink } from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    type FakeController,
    fakeControllerConnectors,
    pairFakeAccessClient,
} from '@nemu/controller/testing'

import { NetworkStateType } from 'expo-network'

import type { HomeSessionServices } from '~/components/home-session'
import type { HomeSubnetStore, NetworkReader } from '~/lib/home-network'
import type { TypedAddressStore } from '~/lib/local-link-reach'

/**
 * This phone's network as `controller.clientNetwork` describes it: on the
 * Home Wi-Fi, on cellular, or on a network it can't identify.
 */
export function fakePhoneNetwork(controller: FakeController): NetworkReader {
    const type = () => {
        const { homeNetwork, homeNetworkSignal } = controller.clientNetwork
        if (!homeNetworkSignal) return NetworkStateType.UNKNOWN
        return homeNetwork ? NetworkStateType.WIFI : NetworkStateType.CELLULAR
    }
    return {
        getNetworkStateAsync: async () => ({
            type: type(),
            isConnected: true,
        }),
        getIpAddressAsync: async () =>
            type() === NetworkStateType.WIFI ? '192.168.1.23' : '0.0.0.0',
        addNetworkStateListener: () => ({ remove: () => {} }),
    }
}

/** Subnets kept in memory, which outlive a provider like the secure store. */
export function createMemoryHomeSubnetStore(): HomeSubnetStore {
    const subnets = new Map<string, string>()
    return {
        get: (controllerId) => subnets.get(controllerId) ?? null,
        set: (controllerId, subnet) => {
            subnets.set(controllerId, subnet)
        },
        clear: (controllerId) => {
            subnets.delete(controllerId)
        },
    }
}

/** Typed addresses kept in memory, as the secure store keeps them. */
export function createMemoryTypedAddressStore(): TypedAddressStore {
    const addresses = new Map<string, string>()
    return {
        get: (controllerId) => addresses.get(controllerId) ?? null,
        set: (controllerId, address) => {
            addresses.set(controllerId, address)
        },
        clear: (controllerId) => {
            addresses.delete(controllerId)
        },
    }
}

/**
 * A Local link that is open and carries nothing, for tests whose pairing
 * stands in for the Controller's handshakes.
 */
export function idleLocalLink(): LocalLink {
    return new LocalLink(() => ({ send: () => {}, close: () => {} }))
}

/** Every Local link fails to open: the app falls back to its fake LAN. */
export async function noLocalLink(): Promise<LocalLink> {
    throw new Error('No Local link in this test')
}

/**
 * Home session services for tests: an in-memory key store paired with each
 * given Home under the given Access Client ID, and fake Controller access
 * for `controller`. The active Home starts as `selected`.
 */
export async function pairedServices(
    controller: FakeController,
    options: {
        selected?: string | null
        /** Access Client ID per Controller to pair this phone with. */
        paired?: Array<[FakeController, string]>
    } = {}
): Promise<{
    services: HomeSessionServices
    keyStore: AccessClientKeyStore
}> {
    const keyStore = createMemoryAccessClientKeyStore()
    for (const [home, accessClientId] of options.paired ?? [
        [controller, 'phone'],
    ]) {
        await pairFakeAccessClient(home, keyStore, { accessClientId })
    }
    let selected =
        options.selected === undefined
            ? controller.controllerId
            : options.selected
    const services: HomeSessionServices = {
        accessClientKeyStore: keyStore,
        activeHomeStore: {
            get: () => selected,
            set: (id) => {
                selected = id
            },
            clear: () => {
                selected = null
            },
        },
        homeSubnetStore: createMemoryHomeSubnetStore(),
        typedAddressStore: createMemoryTypedAddressStore(),
        connectors: {
            ...fakeControllerConnectors(controller),
            openLocalLink: noLocalLink,
            discover: async () =>
                controller.lanReachable
                    ? {
                          baseUrl: controller.baseUrl,
                          health: { status: 'ok' },
                      }
                    : null,
            // Whichever LAN address pairing asks, this Home answers.
            identify: async () => {
                if (!controller.lanReachable) {
                    throw new Error('Network Error')
                }
                return controller.identity()
            },
        },
        network: fakePhoneNetwork(controller),
        pairOnLink: async (_home, _link, staging, progress) => {
            progress.onStep?.({ step: 'pairing' })
            await pairFakeAccessClient(controller, staging)
        },
    }
    return { services, keyStore }
}
