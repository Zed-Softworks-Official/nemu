// Pairing, Invitations and First-Owner claims from the screens, over the
// app's WebSocket Local link (ADR-0044): each address on the fake Home
// network answers `identify` and opens `ws://<address>:6368/link` to a
// Controller that signs and seals its handshakes as Core does.

import {
    type AccessClientKeyStore,
    pairOverLocalLink,
    useController,
} from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    FakeController,
    type FakePairingController,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import { verifyGrant } from '@nemu/protocol/relay-crypto'
import {
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'
import { Text } from 'react-native'

import {
    HomeSessionProvider,
    type HomeSessionServices,
    type MobileHome,
    useHomeSession,
} from '~/components/home-session'
import { PairHomeScreen } from '~/components/pair-home-screen'
import {
    type PendingInvitation,
    SelectHomeScreen,
} from '~/components/select-home-screen'
import type { LocalAddress } from '~/lib/local-link-reach'
import { FakeHomeNetwork } from '~/test/fake-home-network'
import {
    createMemoryHomeSubnetStore,
    createMemoryTypedAddressStore,
    noLocalLink,
} from '~/test/home-session-services'

const GARDEN = '192.168.1.20'
const STUDIO = '192.168.1.21'
const LAKE_AT = '10.0.0.5'

function Session(props: { invitations?: PendingInvitation[] }) {
    const { route, activeHome } = useHomeSession()
    const { status } = useController()
    if (route === 'select-home') {
        return <SelectHomeScreen invitations={props.invitations} />
    }
    if (route === 'pair') return <PairHomeScreen />
    if (route === 'loading') return <Text>Loading Homes</Text>
    return (
        <Text>
            Controlling {activeHome?.name} via {status.mode}
        </Text>
    )
}

/**
 * A phone on `network`. mDNS finds `browsed`, every address by default;
 * pairing runs `pairOverLocalLink` on the Local link the phone opens.
 */
function setup(network: FakeHomeNetwork, browsed?: string[]) {
    const keyStore: AccessClientKeyStore = createMemoryAccessClientKeyStore()
    const typedAddressStore = createMemoryTypedAddressStore()
    let selected: string | null = null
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
        typedAddressStore,
        lastHostStore: createMemoryTypedAddressStore(),
        browseLan: async (): Promise<LocalAddress[]> =>
            (browsed ?? network.hosts()).map((host) => ({ host })),
        openLink: network.openLink,
        connectors: {
            // Once paired, the app's connection needs a fake to settle on.
            ...fakeControllerConnectors(
                new FakeController({ controllerId: 'paired-home' })
            ),
            openLocalLink: noLocalLink,
        },
        identify: network.identify,
        pairOnLink: (home, link, staging, progress) =>
            pairOverLocalLink(link, {
                ...progress,
                controllerId: home.controllerId,
                clientLabel: 'Test phone',
                getToken: async () => 'user_owner',
                keyStore: staging,
                pollIntervalMs: 5,
            }).then(() => {}),
    }
    const tree = (
        homes: MobileHome[] | undefined,
        invitations?: PendingInvitation[]
    ) => (
        <HomeSessionProvider homes={homes} services={services}>
            <Session invitations={invitations} />
        </HomeSessionProvider>
    )
    return { keyStore, typedAddressStore, tree }
}

async function expectPairedWith(
    keyStore: AccessClientKeyStore,
    controller: FakePairingController
) {
    const record = await keyStore.load(controller.controllerId)
    expect(record).not.toBeNull()
    if (!record) return
    // The phone pinned the key that signed its Access grant.
    verifyGrant(
        record.enrollment.grant,
        controller.controllerId,
        controller.signingKey
    )
    expect(record.enrollment.controllerSigningKey).toEqual(
        controller.signingKey
    )
}

async function openClaim() {
    await fireEvent.press(
        screen.getByRole('button', { name: 'Set up a new Controller' })
    )
}

async function typeAddress(address: string) {
    await fireEvent.changeText(
        screen.getByLabelText('Controller IP address'),
        address
    )
    await fireEvent.press(screen.getByRole('button', { name: 'Use address' }))
}

describe('Claiming a new Controller', () => {
    it('lists every Controller on this network by name and claims the one picked over its Local link', async () => {
        const network = new FakeHomeNetwork()
        const garden = network.controller('Garden Room', [GARDEN])
        const studio = network.controller('Studio', [STUDIO])
        const { tree, keyStore } = setup(network)
        await render(tree([]))
        await openClaim()

        expect(
            await screen.findByRole('button', { name: 'Garden Room' })
        ).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Studio' })).toBeTruthy()
        expect(
            screen.getByText(
                'More than one Controller answered. Choose yours by name.'
            )
        ).toBeTruthy()
        expect(screen.getAllByText('Ready to set up')).toHaveLength(2)

        await fireEvent.press(screen.getByRole('button', { name: 'Studio' }))
        expect(
            screen.getByText(/You become the first Owner of Studio/)
        ).toBeTruthy()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Studio' })
        )

        await screen.findByText('Studio is your Home')
        expect(network.linkUrls).toEqual([`ws://${STUDIO}:6368/link`])
        expect(studio.handshakes.map((message) => message.type)).toEqual([
            'startPairing',
            'pair',
        ])
        expect(garden.handshakes).toEqual([])
        await expectPairedWith(keyStore, studio)
        expect(await keyStore.load(garden.controllerId)).toBeNull()

        await fireEvent.press(screen.getByRole('button', { name: 'Continue' }))
        await screen.findByText(/Controlling Studio via/)
    })

    it('shows the new Recovery Key once after the claim, before the Home opens', async () => {
        const network = new FakeHomeNetwork()
        const studio = network.controller('Studio', [STUDIO], {
            firstOwnerClaim: true,
        })
        const { tree } = setup(network)
        await render(tree([]))
        await openClaim()
        await fireEvent.press(
            await screen.findByRole('button', { name: 'Studio' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Studio' })
        )

        await screen.findByText('Studio is your Home')
        expect(screen.getByText(studio.recoveryKey)).toBeTruthy()
        expect(
            screen.getByText(/Store it apart from your backups/)
        ).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()

        await fireEvent.press(
            screen.getByRole('button', { name: 'I’ve stored my Recovery Key' })
        )
        await screen.findByText(/Controlling Studio via/)
        expect(screen.queryByText(studio.recoveryKey)).toBeNull()
    })

    it('shows a Controller that has not registered yet as still connecting, until it has', async () => {
        const network = new FakeHomeNetwork()
        network.unregistered('Garden Room', GARDEN)
        network.controller('Studio', [STUDIO])
        const { tree } = setup(network)
        await render(tree([]))
        await openClaim()

        expect(
            await screen.findByText('Still connecting to Nemu cloud…')
        ).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Garden Room' })).toBeNull()

        network.controller('Garden Room', [GARDEN])
        expect(
            await screen.findByRole(
                'button',
                { name: 'Garden Room' },
                { timeout: 8_000 }
            )
        ).toBeTruthy()
        expect(screen.queryByText('Still connecting to Nemu cloud…')).toBeNull()
    }, 10_000)

    it('lists a Controller once when it answers at more than one address', async () => {
        const network = new FakeHomeNetwork()
        network.controller('Garden Room', [GARDEN, 'garden.local'])
        const { tree } = setup(network)
        await render(tree([]))
        await openClaim()

        expect(
            await screen.findAllByRole('button', { name: 'Garden Room' })
        ).toHaveLength(1)
        expect(
            screen.queryByText(
                'More than one Controller answered. Choose yours by name.'
            )
        ).toBeNull()
    })

    it('finds a Controller at the IP address typed when mDNS finds nothing, and keeps it on the phone', async () => {
        const network = new FakeHomeNetwork()
        const garden = network.controller('Garden Room', [GARDEN])
        const { tree, keyStore, typedAddressStore } = setup(network, [])
        await render(tree([]))
        await openClaim()
        expect(await screen.findByText('No Controllers found')).toBeTruthy()

        await typeAddress('192.168.1')
        expect(
            screen.getByText('Enter an IP address, like 192.168.1.20.')
        ).toBeTruthy()

        await typeAddress(GARDEN)
        await fireEvent.press(
            await screen.findByRole('button', { name: 'Garden Room' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Garden Room' })
        )

        await screen.findByText('Garden Room is your Home')
        expect(network.linkUrls).toEqual([`ws://${GARDEN}:6368/link`])
        await expectPairedWith(keyStore, garden)
        expect(typedAddressStore.get(garden.controllerId)).toBe(GARDEN)
    })

    it('says when no Controller answers, at each address it asked, and can search again', async () => {
        const network = new FakeHomeNetwork()
        const { tree } = setup(network, [])
        await render(tree([]))
        await openClaim()

        expect(await screen.findByText('No Controllers found')).toBeTruthy()
        expect(
            screen.getByText(/No Controller found on this network/)
        ).toBeTruthy()

        await typeAddress('192.168.1.50')
        expect(
            await screen.findByText(
                '192.168.1.50 (typed): Nothing answered at this address'
            )
        ).toBeTruthy()
        expect(
            screen.getByRole('button', { name: 'Search again' })
        ).toBeTruthy()
        await fireEvent.press(screen.getByRole('button', { name: 'Back' }))
        expect(screen.getByText('Choose a Home')).toBeTruthy()
    })

    it('names the host command when the Claim window has closed', async () => {
        const network = new FakeHomeNetwork()
        const garden = network.controller('Garden Room', [GARDEN], {
            pairOutcome: { refuse: 'claim_window_closed' },
        })
        const { tree, keyStore } = setup(network)
        await render(tree([]))
        await openClaim()
        await fireEvent.press(
            await screen.findByRole('button', { name: 'Garden Room' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Garden Room' })
        )

        await screen.findByText('Pairing failed')
        expect(screen.getByText(/nemu-core claim open/)).toBeTruthy()
        expect(await keyStore.load(garden.controllerId)).toBeNull()
    })

    it('asks to finish install first for a Controller that has not registered', async () => {
        const network = new FakeHomeNetwork()
        network.controller('Garden Room', [GARDEN], {
            pairOutcome: { refuse: 'controller_unregistered' },
        })
        const { tree } = setup(network)
        await render(tree([]))
        await openClaim()
        await fireEvent.press(
            await screen.findByRole('button', { name: 'Garden Room' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Garden Room' })
        )

        expect(await screen.findByText(/Finish install first/)).toBeTruthy()
    })

    it('refuses a Controller whose key does not derive the ID it serves, saying where', async () => {
        const network = new FakeHomeNetwork()
        const real = network.controller('Garden Room', [])
        const impostor = network.controller('Garden Room', [GARDEN], {
            controllerId: real.controllerId,
        })
        const { tree, keyStore } = setup(network)
        await render(tree([]))
        await openClaim()
        await fireEvent.press(
            await screen.findByRole('button', { name: 'Garden Room' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Garden Room' })
        )

        expect(
            await screen.findByText(/This isn’t your Home’s Controller/)
        ).toBeTruthy()
        expect(
            screen.getByText(
                `${GARDEN}: It could not prove it is your Home’s Controller`
            )
        ).toBeTruthy()
        // Nothing secret was sent once the signed start did not verify.
        expect(impostor.handshakes.map((message) => message.type)).toEqual([
            'startPairing',
        ])
        expect(await keyStore.load(real.controllerId)).toBeNull()
    })
})

describe('Joining by Invitation', () => {
    it('pairs with the invited Home at an address mDNS found', async () => {
        const network = new FakeHomeNetwork()
        network.controller('Studio', [STUDIO])
        const lake = network.controller('Lake House', [LAKE_AT])
        const { tree, keyStore } = setup(network)
        await render(
            tree(
                [],
                [
                    {
                        controllerId: lake.controllerId,
                        invitationId: 'invitation-1',
                        homeName: 'Lake House',
                    },
                ]
            )
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Join Lake House' })
        )
        expect(screen.getByText(/Your invitation is all it needs/)).toBeTruthy()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Join Lake House' })
        )

        await screen.findByText('Paired')
        expect(network.linkUrls).toEqual([`ws://${LAKE_AT}:6368/link`])
        await expectPairedWith(keyStore, lake)
    })
})

describe('A Member pairing a new phone', () => {
    async function startPairing(
        tree: ReturnType<typeof setup>['tree'],
        lake: FakePairingController
    ) {
        await render(
            tree([{ controllerId: lake.controllerId, name: 'Lake House' }])
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Lake House' })
        )
        // No code to type: one tap starts pairing.
        expect(screen.queryByLabelText(/code/i)).toBeNull()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Pair this phone' })
        )
    }

    it('finds its Home at an address mDNS found', async () => {
        const network = new FakeHomeNetwork()
        const lake = network.controller('Lake House', [LAKE_AT])
        const { tree, keyStore } = setup(network)
        await startPairing(tree, lake)

        await screen.findByText('Paired')
        await expectPairedWith(keyStore, lake)
    })

    it('says why each address failed, then pairs at the IP address typed', async () => {
        const network = new FakeHomeNetwork()
        network.controller('Studio', [STUDIO])
        const lake = network.controller('Lake House', [LAKE_AT])
        network.refusing(GARDEN, {
            registered: true,
            controllerId: lake.controllerId,
            name: 'Lake House',
        })
        // mDNS is blocked for the Lake House's own address.
        const { tree, keyStore, typedAddressStore } = setup(network, [
            STUDIO,
            GARDEN,
            '192.168.1.99',
        ])
        await startPairing(tree, lake)

        await screen.findByText('Pairing failed')
        expect(screen.getByText(/Pair at home/)).toBeTruthy()
        expect(
            screen.getByText(`${STUDIO}: Another Home’s Controller answered`)
        ).toBeTruthy()
        expect(
            screen.getByText(
                `${GARDEN}: The Controller here refused the connection`
            )
        ).toBeTruthy()
        expect(
            screen.getByText('192.168.1.99: Nothing answered at this address')
        ).toBeTruthy()

        await typeAddress(LAKE_AT)
        expect(screen.getByText(`Also looking at ${LAKE_AT}`)).toBeTruthy()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Pair this phone' })
        )

        await screen.findByText('Paired')
        expect(network.linkUrls.at(-1)).toBe(`ws://${LAKE_AT}:6368/link`)
        await expectPairedWith(keyStore, lake)
        expect(typedAddressStore.get(lake.controllerId)).toBe(LAKE_AT)
    })

    it('says no Controller was found when mDNS finds nothing', async () => {
        const network = new FakeHomeNetwork()
        const lake = network.controller('Lake House', [LAKE_AT])
        const { tree } = setup(network, [])
        await startPairing(tree, lake)

        await screen.findByText('Pairing failed')
        expect(
            screen.getByText(/No Controller found on this network/)
        ).toBeTruthy()
        expect(screen.getByLabelText('Controller IP address')).toBeTruthy()
    })

    it('forgets a typed address', async () => {
        const network = new FakeHomeNetwork()
        const lake = network.controller('Lake House', [LAKE_AT])
        const { tree, typedAddressStore } = setup(network, [])
        typedAddressStore.set(lake.controllerId, '10.0.0.9')
        await render(
            tree([{ controllerId: lake.controllerId, name: 'Lake House' }])
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Lake House' })
        )

        expect(screen.getByText('Also looking at 10.0.0.9')).toBeTruthy()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Forget address' })
        )

        expect(screen.getByLabelText('Controller IP address')).toBeTruthy()
        expect(typedAddressStore.get(lake.controllerId)).toBeNull()
    })

    it('waits for approval, then carries on by itself once approved', async () => {
        const network = new FakeHomeNetwork()
        const lake = network.controller('Lake House', [LAKE_AT], {
            pairOutcome: 'awaitingApproval',
        })
        const { tree, keyStore } = setup(network)
        await startPairing(tree, lake)

        await screen.findByText('Waiting for approval')
        expect(
            screen.getByText(/carries on by itself once it is approved/)
        ).toBeTruthy()
        expect(screen.getByText(/ask an Owner, and approve/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
        expect(await keyStore.load(lake.controllerId)).toBeNull()

        const [approvalId] = lake.pendingApprovals()
        lake.decide(approvalId ?? '', 'approved')
        await screen.findByText('Paired')
        await expectPairedWith(keyStore, lake)
    })

    it.each([
        ['denied', 'This device was denied.'],
        ['expired', /Nobody approved this device within 5 minutes/],
    ] as const)('says when the request is %s', async (decision, message) => {
        const network = new FakeHomeNetwork()
        const lake = network.controller('Lake House', [LAKE_AT], {
            pairOutcome: 'awaitingApproval',
        })
        const { tree, keyStore } = setup(network)
        await startPairing(tree, lake)

        await screen.findByText('Waiting for approval')
        await waitFor(() => expect(lake.pendingApprovals()).toHaveLength(1))
        lake.decide(lake.pendingApprovals()[0] ?? '', decision)

        expect(await screen.findByText(message)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
        expect(await keyStore.load(lake.controllerId)).toBeNull()
    })
})
