import {
    type AccessClientKeyStore,
    type LocalPairingProgress,
    PAIR_AGAIN_ERROR_CODES,
    useController,
} from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    FakeController,
    fakeControllerConnectors,
    pairFakeAccessClient,
} from '@nemu/controller/testing'
import { ApiError } from '@nemu/protocol'
import {
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'
import { NetworkStateType } from 'expo-network'
import { Text } from 'react-native'

import {
    HomeSessionProvider,
    type HomeSessionServices,
    type MobileHome,
    pairAgainNotice,
    useHomeSession,
} from '~/components/home-session'
import { PairHomeScreen } from '~/components/pair-home-screen'
import { SelectHomeScreen } from '~/components/select-home-screen'
import { Button } from '~/components/ui/button'
import {
    createMemoryHomeSubnetStore,
    createMemoryTypedAddressStore,
    fakePhoneNetwork,
    idleLocalLink,
    noLocalLink,
    pairedServices,
} from '~/test/home-session-services'

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }
const CITY: MobileHome = { controllerId: 'city', name: 'City Flat' }

function Session() {
    const { route, activeHome, clearPairing } = useHomeSession()
    const { status } = useController()
    if (route === 'select-home') return <SelectHomeScreen />
    if (route === 'pair') return <PairHomeScreen />
    if (route === 'loading') return <Text>Loading Homes</Text>
    return (
        <>
            <Text>
                Controlling {activeHome?.name} via {status.mode}
            </Text>
            <Button onPress={() => clearPairing()} title="Remove this phone" />
        </>
    )
}

function setup(options?: {
    selected?: string
    controller?: FakeController
    /** Runs inside pairing, before the fake Controller pairs this phone. */
    pairStep?: (progress: LocalPairingProgress) => Promise<void>
}) {
    const controller =
        options?.controller ??
        new FakeController({
            controllerId: 'lake',
            baseUrl: 'http://lake.local:6368',
        })
    const keyStore: AccessClientKeyStore = createMemoryAccessClientKeyStore()
    let selected = options?.selected ?? null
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
        network: fakePhoneNetwork(controller),
        // mDNS finds the Home's address; its Local link carries the
        // handshakes `pairOnLink` stands in for.
        browseLan: async () => [{ host: '192.168.1.20' }],
        openLink: async () => idleLocalLink(),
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
        pairOnLink: async (_home, _link, staging, progress) => {
            progress.onStep?.({ step: 'pairing' })
            await options?.pairStep?.(progress)
            await pairFakeAccessClient(controller, staging)
        },
    }
    const tree = (homes: MobileHome[] | undefined) => (
        <HomeSessionProvider homes={homes} services={services}>
            <Session />
        </HomeSessionProvider>
    )
    return { controller, keyStore, services, tree }
}

describe('Home selection', () => {
    it('waits for the Home list, then asks which Home to control', async () => {
        const { tree } = setup()
        const view = await render(tree(undefined))
        expect(screen.getByText('Loading Homes')).toBeTruthy()

        await view.rerender(tree([LAKE, CITY]))
        expect(screen.getByText('Choose a Home')).toBeTruthy()
        expect(screen.getByText('Lake House')).toBeTruthy()
        expect(screen.getByText('City Flat')).toBeTruthy()
    })

    it('explains what to do when the Account has no Homes', async () => {
        const { tree } = setup()
        await render(tree([]))
        expect(screen.getByText('No Homes yet')).toBeTruthy()
    })

    it('tells a Member of one Home about an Invitation to another', async () => {
        const { services } = setup()
        await render(
            <HomeSessionProvider homes={[LAKE]} services={services}>
                <SelectHomeScreen
                    invitations={[
                        {
                            controllerId: 'city',
                            invitationId: 'invitation-2',
                            homeName: 'City Flat',
                        },
                    ]}
                />
            </HomeSessionProvider>
        )
        expect(screen.getByText('Lake House')).toBeTruthy()
        expect(
            screen.getByText('You’re invited to City Flat. Accept it at home.')
        ).toBeTruthy()
    })

    it('tells an invitee with no Homes to accept their Invitation at home', async () => {
        const { services } = setup()
        await render(
            <HomeSessionProvider homes={[]} services={services}>
                <SelectHomeScreen
                    invitations={[
                        {
                            controllerId: 'lake',
                            invitationId: 'invitation-1',
                            homeName: 'Lake House',
                        },
                    ]}
                />
            </HomeSessionProvider>
        )
        expect(
            screen.getByText('You’re invited to Lake House. Accept it at home.')
        ).toBeTruthy()
    })

    it('asks a phone that is not paired to pair with the chosen Home', async () => {
        const { tree } = setup()
        await render(tree([LAKE, CITY]))
        await fireEvent.press(
            screen.getByRole('button', { name: 'Lake House' })
        )
        expect(screen.getByText('Lake House')).toBeTruthy()
        expect(
            screen.getByRole('button', { name: 'Pair this phone' })
        ).toBeTruthy()
    })
})

describe('Access Client pairing', () => {
    async function startPairing(tree: ReturnType<typeof setup>['tree']) {
        const view = await render(tree([LAKE]))
        await fireEvent.press(
            screen.getByRole('button', { name: 'Lake House' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Pair this phone' })
        )
        return view
    }

    it('reaches an authorized Controller session over LAN without a code', async () => {
        const { tree, controller } = setup()
        await startPairing(tree)
        await screen.findByText('Paired')
        expect(screen.queryByLabelText('Pairing code')).toBeNull()

        await fireEvent.press(screen.getByRole('button', { name: 'Continue' }))
        await screen.findByText('Controlling Lake House via lan')
        expect(controller.connectedTransports()).toHaveLength(1)
    })

    it('stays on the paired result when the Home list reloads', async () => {
        const { tree } = setup()
        const view = await startPairing(tree)
        await screen.findByText('Paired')

        // Recording the Membership reloads `listMine` with new objects.
        await view.rerender(tree([{ ...LAKE }]))
        expect(screen.getByText('Paired')).toBeTruthy()
    })

    it('shows a refused pairing as a failure the person can retry', async () => {
        const { tree } = setup({
            pairStep: async () => {
                throw new ApiError('not_a_member', 'not a member', 403)
            },
        })
        await startPairing(tree)

        await screen.findByText('Pairing failed')
        expect(screen.getByText(/not a member of this Home/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    })

    it('waits for approval, then cancels and keeps nothing on the phone', async () => {
        const { tree, keyStore } = setup({
            pairStep: (progress) => {
                progress.onStep?.({
                    step: 'awaitingApproval',
                    approvalId: 'approval-1',
                    expiresAt: new Date(Date.now() + 300_000).toISOString(),
                })
                return new Promise((_resolve, reject) => {
                    progress.signal?.addEventListener('abort', () =>
                        reject(new Error('cancelled'))
                    )
                })
            },
        })
        await startPairing(tree)
        await screen.findByText('Waiting for approval')

        await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))

        await screen.findByText('Pairing cancelled')
        expect(await keyStore.load('lake')).toBeNull()
    })

    it('asks to pair at home when the Home is not on this network', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            baseUrl: 'http://lake.local:6368',
            lanReachable: false,
        })
        const { tree, keyStore } = setup({ controller })
        await render(tree([LAKE]))
        await fireEvent.press(
            screen.getByRole('button', { name: 'Lake House' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Pair this phone' })
        )

        await screen.findByText('Pairing failed')
        expect(screen.getByText(/Pair at home/)).toBeTruthy()
        expect(
            screen.queryByRole('button', {
                name: 'Pair over the internet instead',
            })
        ).toBeNull()
        expect(await keyStore.load('lake')).toBeNull()
    })
})

describe('Returning to a paired Home', () => {
    async function pairedSetup(controller = lake()) {
        const session = setup({ controller, selected: 'lake' })
        const record = await pairFakeAccessClient(controller, session.keyStore)
        return { ...session, record }
    }

    function lake() {
        return new FakeController({
            controllerId: 'lake',
            baseUrl: 'http://lake.local:6368',
        })
    }

    it('can pair again after clearing the keys on this phone', async () => {
        const { tree, keyStore } = await pairedSetup()
        await render(tree([LAKE]))
        await screen.findByText('Controlling Lake House via lan')

        await fireEvent.press(
            screen.getByRole('button', { name: 'Remove this phone' })
        )

        await screen.findByRole('button', { name: 'Pair this phone' })
        expect(await keyStore.load('lake')).toBeNull()
    })

    it('connects with its keys without asking to pair again', async () => {
        const { tree, controller, record } = await pairedSetup()
        await render(tree([LAKE]))

        await screen.findByText('Controlling Lake House via lan')
        await waitFor(() =>
            expect(controller.presentedAccessClientIds).toContain(
                record.enrollment.accessClientId
            )
        )
    })

    it('opens its Local link at the typed address and the addresses mDNS finds, never the LAN HTTP routes', async () => {
        const { tree, controller, services } = await pairedSetup()
        const fake = fakeControllerConnectors(controller)
        const linkUrls: string[] = []
        services.typedAddressStore.set('lake', '192.168.1.50')
        services.browseLan = async () => [
            { host: '192.168.1.20' },
            // mDNS ties this one to another Controller: it is not tried.
            { host: '192.168.1.21', controllerId: 'studio' },
        ]
        services.openLink = async (url) => {
            linkUrls.push(url)
            throw new Error('refused')
        }
        // The Controller answers on the LAN, but only Local links and the
        // Relay are the app's paths to it.
        services.connectors = {
            // Every address the phone asks answers as this Home.
            identify: async () => controller.identity(),
            createRelayTransport: fake.createRelayTransport,
        }
        await render(tree([LAKE]))

        await screen.findByText('Controlling Lake House via relay')
        expect(linkUrls).toEqual([
            'ws://192.168.1.50:6368/link',
            'ws://192.168.1.20:6368/link',
        ])
        expect(controller.connectedTransports()).toEqual([
            expect.objectContaining({ mode: 'relay' }),
        ])
    })

    it('asks to pair again at home once the Controller revokes this phone', async () => {
        const { tree, controller, keyStore, record } = await pairedSetup()
        controller.revokeAccessClient(record.enrollment.accessClientId)
        await render(tree([LAKE]))

        await screen.findByRole('button', { name: 'Pair this phone' })
        expect(screen.getByText(/was removed from Lake House/)).toBeTruthy()
        expect(screen.getByText(/Pair it again at home/)).toBeTruthy()
        expect(await keyStore.load('lake')).toBeNull()
    })
})

describe('pairAgainNotice', () => {
    it('gives every reason to pair again its own notice', () => {
        const notices = PAIR_AGAIN_ERROR_CODES.map((reason) =>
            pairAgainNotice(reason, 'Lake House')
        )
        expect(new Set(notices).size).toBe(PAIR_AGAIN_ERROR_CODES.length)
        for (const notice of notices) expect(notice).toMatch(/Lake House/)
    })

    it('tells a phone that held a retired bearer token to pair again at home', () => {
        expect(pairAgainNotice('bearer_token_retired', 'Lake House')).toBe(
            'Nemu now pairs each phone with its own keys. Pair this phone again at home to keep using Lake House.'
        )
    })
})

describe('Home-network reach while the Controller is unreachable', () => {
    function Reach() {
        const { status, unreachable, reprobe } = useController()
        const { route, clearPairing } = useHomeSession()
        return (
            <>
                <Text>via {route === 'app' ? status.mode : route}</Text>
                <Text>
                    Home network:{' '}
                    {unreachable ? String(unreachable.homeNetwork) : 'n/a'}
                </Text>
                <Button onPress={() => void reprobe()} title="Reconnect" />
                <Button
                    onPress={() => clearPairing()}
                    title="Remove this phone"
                />
            </>
        )
    }

    type PhoneNetwork = {
        type: NetworkStateType
        ip: string
        lanReachable?: boolean
        changed?: () => void
    }

    function openApp(services: HomeSessionServices, network: PhoneNetwork) {
        return render(
            <HomeSessionProvider
                homes={[LAKE]}
                services={{
                    ...services,
                    network: {
                        getNetworkStateAsync: async () => ({
                            type: network.type,
                            isConnected: network.type !== NetworkStateType.NONE,
                        }),
                        getIpAddressAsync: async () => network.ip,
                        addNetworkStateListener: (listener) => {
                            network.changed = () =>
                                listener({
                                    type: network.type,
                                    isConnected: true,
                                })
                            return {
                                remove: () => {
                                    network.changed = undefined
                                },
                            }
                        },
                    },
                }}
            >
                <Reach />
            </HomeSessionProvider>
        )
    }

    async function phoneAt(network: PhoneNetwork) {
        const controller = new FakeController({
            controllerId: 'lake',
            baseUrl: 'http://192.168.1.20:6368',
        })
        controller.lanReachable = network.lanReachable ?? true
        const { services, keyStore } = await pairedServices(controller)
        await openApp(services, network)
        return { controller, services, keyStore }
    }

    async function loseController(controller: FakeController) {
        controller.goOffline()
        fireEvent.press(screen.getByText('Reconnect'))
        await screen.findByText('via offline')
    }

    it('is true on the Wi-Fi subnet this phone reached the Controller from', async () => {
        const network = { type: NetworkStateType.WIFI, ip: '192.168.1.23' }
        const { controller } = await phoneAt(network)
        await screen.findByText('via lan')
        network.ip = '192.168.1.40'
        await loseController(controller)
        expect(await screen.findByText('Home network: reached')).toBeTruthy()
    })

    it('is false on another Wi-Fi subnet', async () => {
        const network = { type: NetworkStateType.WIFI, ip: '192.168.1.23' }
        const { controller } = await phoneAt(network)
        await screen.findByText('via lan')
        network.ip = '10.0.0.5'
        await loseController(controller)
        expect(await screen.findByText('Home network: unreached')).toBeTruthy()
    })

    it('follows a new Wi-Fi subnet the phone joins while still on the Home network', async () => {
        const network: PhoneNetwork = {
            type: NetworkStateType.WIFI,
            ip: '192.168.1.23',
        }
        const { controller, services } = await phoneAt(network)
        await screen.findByText('via lan')
        await waitFor(() =>
            expect(services.homeSubnetStore.get('lake')).toBe('192.168.1')
        )
        network.ip = '10.0.0.5'
        network.changed?.()
        await waitFor(() =>
            expect(services.homeSubnetStore.get('lake')).toBe('10.0.0')
        )
        await loseController(controller)
        expect(await screen.findByText('Home network: reached')).toBeTruthy()
    })

    it('is false on cellular', async () => {
        const network = { type: NetworkStateType.WIFI, ip: '192.168.1.23' }
        const { controller } = await phoneAt(network)
        await screen.findByText('via lan')
        network.type = NetworkStateType.CELLULAR
        await loseController(controller)
        expect(await screen.findByText('Home network: unreached')).toBeTruthy()
    })

    it('is true on the remembered subnet after an app restart with the Controller silent', async () => {
        const network = { type: NetworkStateType.WIFI, ip: '192.168.1.23' }
        const { controller, services } = await phoneAt(network)
        await screen.findByText('via lan')
        await waitFor(() =>
            expect(services.homeSubnetStore.get('lake')).toBe('192.168.1')
        )
        await screen.unmount()
        controller.goOffline()
        network.ip = '192.168.1.40'
        await openApp(services, network)
        expect(await screen.findByText('Home network: reached')).toBeTruthy()
    })

    it('forgets the subnet with the Home', async () => {
        const network = { type: NetworkStateType.WIFI, ip: '192.168.1.23' }
        const { controller, services, keyStore } = await phoneAt(network)
        await screen.findByText('via lan')
        await waitFor(() =>
            expect(services.homeSubnetStore.get('lake')).toBe('192.168.1')
        )
        fireEvent.press(screen.getByText('Remove this phone'))
        await screen.findByText('via pair')
        await screen.unmount()
        await pairFakeAccessClient(controller, keyStore, {
            accessClientId: 'phone-again',
        })
        controller.goOffline()
        await openApp(services, network)
        expect(await screen.findByText('Home network: unknown')).toBeTruthy()
    })

    it('is unknown on Wi-Fi before this phone has reached the Controller over LAN', async () => {
        const { controller } = await phoneAt({
            type: NetworkStateType.WIFI,
            ip: '192.168.1.23',
            lanReachable: false,
        })
        controller.relayReachable = false
        fireEvent.press(screen.getByText('Reconnect'))
        expect(await screen.findByText('Home network: unknown')).toBeTruthy()
    })
})
