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

export function idleLocalLink(): LocalLink {
    return new LocalLink(() => ({ send: () => {}, close: () => {} }))
}

export async function noLocalLink(): Promise<LocalLink> {
    throw new Error('No Local link in this test')
}

export async function pairedServices(
    controller: FakeController,
    options: {
        selected?: string | null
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
        lastHostStore: createMemoryTypedAddressStore(),
        connectors: {
            ...fakeControllerConnectors(controller),
            openLocalLink: noLocalLink,
        },
        identify: async () => {
            if (!controller.lanReachable) {
                throw new Error('Network Error')
            }
            return controller.identity()
        },
        network: fakePhoneNetwork(controller),
        pairOnLink: async (_home, _link, staging, progress) => {
            progress.onStep?.({ step: 'pairing' })
            await pairFakeAccessClient(controller, staging)
        },
    }
    return { services, keyStore }
}
