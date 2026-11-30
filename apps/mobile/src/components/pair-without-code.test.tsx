import {
    type AccessClientKeyStore,
    type LocalPairingProgress,
    useController,
} from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    FakeController,
    fakeControllerConnectors,
    pairFakeAccessClient,
} from '@nemu/controller/testing'
import type { IdentifyResponse } from '@nemu/protocol'
import { ApiError } from '@nemu/protocol'
import { fireEvent, render, screen } from '@testing-library/react-native'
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

/** Controllers on this network, by the address each answers at. */
type Network = Record<string, IdentifyResponse>

const GARDEN = 'http://192.168.1.20:6368'
const STUDIO = 'http://192.168.1.21:6368'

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
 * A phone on a network with the given Controllers. mDNS finds `browsed`;
 * every address answers only as the Controller it belongs to. Pairing
 * pairs with whichever fake Controller its `controllerId` names.
 */
function setup(options: {
    network: Network
    browsed?: string[]
    /** Runs inside pairing, before the Controller pairs this phone. */
    pairStep?: (progress: LocalPairingProgress) => Promise<void>
}) {
    const keyStore: AccessClientKeyStore = createMemoryAccessClientKeyStore()
    const controllers = new Map<string, FakeController>()
    for (const [baseUrl, identity] of Object.entries(options.network)) {
        if (!identity.registered) continue
        controllers.set(
            identity.controllerId,
            new FakeController({
                controllerId: identity.controllerId,
                name: identity.name,
                baseUrl,
            })
        )
    }
    const pairedWith: Array<{ home: MobileHome; baseUrl: string }> = []
    let selected: string | null = null
    const first = [...controllers.values()][0]
    if (!first) throw new Error('no Controllers on this network')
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
        browseLan: async () => options.browsed ?? Object.keys(options.network),
        connectors: {
            ...fakeControllerConnectors(first),
            identify: async (baseUrl) => {
                const identity = options.network[baseUrl.replace(/\/$/, '')]
                if (!identity) throw new Error('Network Error')
                return identity
            },
        },
        pairOnLan: async (home, baseUrl, staging, progress) => {
            pairedWith.push({ home, baseUrl })
            progress.onStep?.({ step: 'pairing' })
            await options.pairStep?.(progress)
            const controller = controllers.get(home.controllerId)
            if (!controller) throw new Error('no such Controller')
            await pairFakeAccessClient(controller, staging)
        },
    }
    const tree = (
        homes: MobileHome[] | undefined,
        invitations?: PendingInvitation[]
    ) => (
        <HomeSessionProvider homes={homes} services={services}>
            <Session invitations={invitations} />
        </HomeSessionProvider>
    )
    return { keyStore, pairedWith, tree }
}

const TWO_NEW_CONTROLLERS: Network = {
    [GARDEN]: {
        registered: true,
        controllerId: 'garden',
        name: 'Garden Room',
        claimable: true,
    },
    [STUDIO]: {
        registered: true,
        controllerId: 'studio',
        name: 'Studio',
        claimable: true,
    },
}

async function openClaim() {
    await fireEvent.press(
        screen.getByRole('button', { name: 'Set up a new Controller' })
    )
}

describe('Claiming a new Controller', () => {
    it('lists every Controller on this network by name and claims the one picked', async () => {
        const { tree, pairedWith, keyStore } = setup({
            network: TWO_NEW_CONTROLLERS,
        })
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
        expect(pairedWith.map((p) => p.home.controllerId)).toEqual(['studio'])
        expect(pairedWith[0]?.baseUrl).toBe(STUDIO)
        expect(await keyStore.load('studio')).not.toBeNull()
        expect(await keyStore.load('garden')).toBeNull()

        await fireEvent.press(screen.getByRole('button', { name: 'Continue' }))
        await screen.findByText(/Controlling Studio via/)
    })

    it('shows a Controller that has not registered yet as still connecting, until it has', async () => {
        const network: Network = {
            [GARDEN]: { registered: false, name: 'Garden Room' },
            [STUDIO]: TWO_NEW_CONTROLLERS[STUDIO] as IdentifyResponse,
        }
        const { tree } = setup({ network })
        await render(tree([]))
        await openClaim()

        expect(
            await screen.findByText('Still connecting to Nemu cloud…')
        ).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Garden Room' })).toBeNull()

        network[GARDEN] = TWO_NEW_CONTROLLERS[GARDEN] as IdentifyResponse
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
        const { tree } = setup({
            network: {
                [GARDEN]: TWO_NEW_CONTROLLERS[GARDEN] as IdentifyResponse,
                'http://garden.local:6368': TWO_NEW_CONTROLLERS[
                    GARDEN
                ] as IdentifyResponse,
            },
        })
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

    it('finds a Controller at nemu.local when mDNS finds nothing', async () => {
        const { tree, pairedWith } = setup({
            network: {
                'http://nemu.local:6368': TWO_NEW_CONTROLLERS[
                    GARDEN
                ] as IdentifyResponse,
            },
            browsed: [],
        })
        await render(tree([]))
        await openClaim()

        await fireEvent.press(
            await screen.findByRole('button', { name: 'Garden Room' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Set up Garden Room' })
        )
        await screen.findByText('Garden Room is your Home')
        expect(pairedWith[0]?.baseUrl).toBe('http://nemu.local:6368')
    })

    it("also asks at the issued hostnames of the Account's Homes", async () => {
        const { tree } = setup({
            network: {
                'https://garden.lan.nemu.sh:6368': {
                    registered: true,
                    controllerId: 'garden',
                    name: 'Garden Room',
                    claimable: true,
                },
                [STUDIO]: TWO_NEW_CONTROLLERS[STUDIO] as IdentifyResponse,
            },
            browsed: [STUDIO],
        })
        await render(
            tree([
                {
                    controllerId: 'garden',
                    name: 'Garden Room',
                    lanHostname: 'garden.lan.nemu.sh',
                },
            ])
        )
        await openClaim()

        expect(
            await screen.findByRole('button', { name: 'Garden Room' })
        ).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Studio' })).toBeTruthy()
    })

    it('says when no Controller answers, and can search again', async () => {
        const { tree } = setup({ network: TWO_NEW_CONTROLLERS, browsed: [] })
        await render(tree([]))
        await openClaim()

        expect(await screen.findByText('No Controllers found')).toBeTruthy()
        expect(
            screen.getByRole('button', { name: 'Search again' })
        ).toBeTruthy()
        await fireEvent.press(screen.getByRole('button', { name: 'Back' }))
        expect(screen.getByText('Choose a Home')).toBeTruthy()
    })

    it('names the host command when the Claim window has closed', async () => {
        const { tree, keyStore } = setup({
            network: {
                [GARDEN]: {
                    registered: true,
                    controllerId: 'garden',
                    name: 'Garden Room',
                    claimable: false,
                },
            },
            pairStep: async () => {
                throw new ApiError(
                    'claim_window_closed',
                    'claim window closed',
                    403
                )
            },
        })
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
        expect(await keyStore.load('garden')).toBeNull()
    })

    it('asks to finish install first for a Controller Nemu cloud does not know', async () => {
        const { tree } = setup({
            network: {
                [GARDEN]: TWO_NEW_CONTROLLERS[GARDEN] as IdentifyResponse,
            },
            pairStep: async () => {
                throw new ApiError(
                    'controller_unregistered',
                    'unregistered',
                    404
                )
            },
        })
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

    it('refuses a Controller whose key does not match its registration', async () => {
        const { tree } = setup({
            network: {
                [GARDEN]: TWO_NEW_CONTROLLERS[GARDEN] as IdentifyResponse,
            },
            pairStep: async () => {
                throw new ApiError(
                    'controller_key_mismatch',
                    'key mismatch',
                    403
                )
            },
        })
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
    })
})

describe('Joining by Invitation', () => {
    it('pairs with the invited Home at the address its Invitation names', async () => {
        const { tree, pairedWith } = setup({
            network: {
                'https://lake.lan.nemu.sh:6368': {
                    registered: true,
                    controllerId: 'lake',
                    name: 'Lake House',
                },
            },
            browsed: [],
        })
        await render(
            tree(
                [],
                [
                    {
                        controllerId: 'lake',
                        invitationId: 'invitation-1',
                        homeName: 'Lake House',
                        lanHostname: 'lake.lan.nemu.sh',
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
        expect(pairedWith[0]?.baseUrl).toBe('https://lake.lan.nemu.sh:6368')
    })
})

describe('A Member pairing a new phone', () => {
    const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }
    const LAKE_AT = 'http://10.0.0.5:6368'

    async function startPairing(tree: ReturnType<typeof setup>['tree']) {
        await render(tree([LAKE]))
        await fireEvent.press(
            screen.getByRole('button', { name: 'Lake House' })
        )
        // No code to type: one tap starts pairing.
        expect(screen.queryByLabelText(/code/i)).toBeNull()
        expect(screen.queryByText(/code/i)).toBeNull()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Pair this phone' })
        )
    }

    it('finds its Home at an address mDNS found', async () => {
        const { tree, pairedWith } = setup({
            network: {
                [LAKE_AT]: {
                    registered: true,
                    controllerId: 'lake',
                    name: 'Lake House',
                },
            },
        })
        await startPairing(tree)

        await screen.findByText('Paired')
        expect(pairedWith[0]?.baseUrl).toBe(LAKE_AT)
    })

    it('waits for approval, then carries on by itself once approved', async () => {
        let approve: () => void = () => {}
        const { tree, keyStore } = setup({
            network: {
                [LAKE_AT]: {
                    registered: true,
                    controllerId: 'lake',
                    name: 'Lake House',
                },
            },
            pairStep: (progress) => {
                progress.onStep?.({
                    step: 'awaitingApproval',
                    approvalId: 'approval-1',
                    expiresAt: new Date(Date.now() + 300_000).toISOString(),
                })
                return new Promise<void>((resolve) => {
                    approve = resolve
                })
            },
        })
        await startPairing(tree)

        await screen.findByText('Waiting for approval')
        expect(
            screen.getByText(/carries on by itself once it is approved/)
        ).toBeTruthy()
        expect(screen.getByText(/ask an Owner, and approve/)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
        expect(await keyStore.load('lake')).toBeNull()

        approve()
        await screen.findByText('Paired')
        expect(await keyStore.load('lake')).not.toBeNull()
    })

    it.each([
        ['approval_denied', 'This device was denied.'],
        ['approval_expired', /Nobody approved this device within 5 minutes/],
    ] as const)('says when the request ends as %s', async (code, message) => {
        const { tree, keyStore } = setup({
            network: {
                [LAKE_AT]: {
                    registered: true,
                    controllerId: 'lake',
                    name: 'Lake House',
                },
            },
            pairStep: async (progress) => {
                progress.onStep?.({
                    step: 'awaitingApproval',
                    approvalId: 'approval-1',
                    expiresAt: new Date(Date.now() + 300_000).toISOString(),
                })
                throw new ApiError(code, code, 403)
            },
        })
        await startPairing(tree)

        expect(await screen.findByText(message)).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
        expect(await keyStore.load('lake')).toBeNull()
    })
})
