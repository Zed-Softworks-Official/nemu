import type { AccessClientKeyStore } from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    type FakeController,
    fakeControllerConnectors,
    pairFakeAccessClient,
} from '@nemu/controller/testing'

import { NetworkStateType } from 'expo-network'

import type { HomeSessionServices } from '~/components/home-session'
import type { HomeSubnetStore, NetworkReader } from '~/lib/home-network'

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
        connectors: {
            ...fakeControllerConnectors(controller),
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
        pairOnLan: async (_home, _baseUrl, staging, progress) => {
            progress.onStep?.({ step: 'pairing' })
            await pairFakeAccessClient(controller, staging)
        },
    }
    return { services, keyStore }
}
