import {
    FakeController,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import { Stack } from 'expo-router'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
    waitFor,
} from 'expo-router/testing-library'
import { useState } from 'react'

import {
    HomeSessionProvider,
    type HomeSessionServices,
} from '~/components/home-session'
import { NO_CONTROLLER_FOUND } from '~/lib/local-link-reach'
import type { LanBrowser } from '~/lib/mdns-browser'
import { type FakeEnvelopes, FakeHomeNetwork } from '~/test/fake-home-network'
import { pairedServices } from '~/test/home-session-services'
import { UpdatesHost } from '~/test/updates-host'
import {
    FAKE_ACCESS_CLIENT_ID,
    FAKE_HOME_ID,
    FakeRelayMailbox,
} from '../../../../packages/controller/src/transports/fake-relay-mailbox'

const TAB = '(app)/(tabs)/(home,devices,energy)'

jest.mock('~/components/drawer-menu-button', () => ({
    DrawerMenuButton: () => null,
}))

const HERE = '192.168.1.20'
const ELSEWHERE = '192.168.1.21'
const SAVED = '192.168.1.50'

const ON_HOME_NETWORK = 'Connected directly on the Home network.'
const ON_RELAY = 'Connected through the Relay, encrypted end to end.'

type Setup = {
    network: FakeHomeNetwork
    browsed?: string[]
    browseLan?: LanBrowser
    saved?: string
    relayReachable?: boolean
    relayAllowed?: boolean
}

async function lakeKeys(): Promise<FakeRelayMailbox> {
    const mailbox = new FakeRelayMailbox()
    await mailbox.pair()
    return mailbox
}

async function openSettings(mailbox: FakeRelayMailbox, options: Setup) {
    const { network, browsed = [], saved, relayReachable = true } = options
    const controller = new FakeController({
        controllerId: FAKE_HOME_ID,
        name: 'Lake House',
        lanReachable: false,
        relayReachable,
        acceptedAccessClients: [FAKE_ACCESS_CLIENT_ID],
    })
    const { services } = await pairedServices(controller, { paired: [] })
    const { createRelayTransport, readUpdaterStatus } =
        fakeControllerConnectors(controller)
    Object.assign(services, {
        accessClientKeyStore: mailbox.keyStore,
        identify: (baseUrl) => network.identify(baseUrl),
        openLink: network.openLink,
        browseLan:
            options.browseLan ??
            (async () => browsed.map((host) => ({ host }))),
        connectors: { createRelayTransport, readUpdaterStatus },
    } satisfies Partial<HomeSessionServices>)
    if (saved) services.typedAddressStore.set(FAKE_HOME_ID, saved)
    let allowRelay = () => {}
    function App() {
        const [relayAllowed, setRelayAllowed] = useState(
            options.relayAllowed ?? true
        )
        allowRelay = () => setRelayAllowed(true)
        return (
            <HomeSessionProvider
                homes={[{ controllerId: FAKE_HOME_ID, name: 'Lake House' }]}
                relayAllowed={relayAllowed}
                services={services}
            >
                <UpdatesHost>
                    <Stack />
                </UpdatesHost>
            </HomeSessionProvider>
        )
    }
    const app = await renderRouter(
        {
            _layout: App,
            [`${TAB}/settings`]: require('../app/(app)/(tabs)/(home,devices,energy)/settings'),
            [`${TAB}/settings/controller-address`]: require('../app/(app)/(tabs)/(home,devices,energy)/settings/controller-address'),
        },
        { initialUrl: '/settings' }
    )
    return {
        app,
        services,
        allowRelay: () => act(async () => allowRelay()),
    }
}

function lakeAt(host: string, envelopes: FakeEnvelopes): FakeHomeNetwork {
    const network = new FakeHomeNetwork()
    network.paired('Lake House', host, FAKE_HOME_ID, envelopes)
    return network
}

describe('Home network in Settings away from the Local link', () => {
    it('lists an address where nothing answered', async () => {
        await openSettings(await lakeKeys(), {
            network: new FakeHomeNetwork(),
            browsed: [HERE],
        })

        expect(
            await screen.findByText(`${HERE}: Nothing answered at this address`)
        ).toBeTruthy()
        expect(screen.getByText(ON_RELAY)).toBeTruthy()
        expect(screen.queryByText(NO_CONTROLLER_FOUND)).toBeNull()
    })

    it('lists a refusal and another Home’s Controller, each with its reason', async () => {
        const network = new FakeHomeNetwork()
        network.refusing(HERE, {
            registered: true,
            controllerId: FAKE_HOME_ID,
            name: 'Lake House',
        })
        network.controller('Studio', [ELSEWHERE])
        await openSettings(await lakeKeys(), {
            network,
            browsed: [HERE, ELSEWHERE],
        })

        expect(
            await screen.findByText(
                `${HERE}: The Controller here refused the connection`
            )
        ).toBeTruthy()
        expect(
            screen.getByText(`${ELSEWHERE}: Another Home’s Controller answered`)
        ).toBeTruthy()
    })

    it('says an address answered when the connection there did not finish', async () => {
        await openSettings(await lakeKeys(), {
            network: lakeAt(HERE, 'hangsUp'),
            browsed: [HERE],
        })

        expect(
            await screen.findByText(
                `${HERE}: The Controller here answered, but the connection did not finish`
            )
        ).toBeTruthy()
        expect(screen.getByText(ON_RELAY)).toBeTruthy()
    })

    it('says no Controller was found only once a search has finished', async () => {
        let finishBrowsing = () => {}
        await openSettings(await lakeKeys(), {
            network: new FakeHomeNetwork(),
            browseLan: () =>
                new Promise((resolve) => {
                    finishBrowsing = () => resolve([])
                }),
        })
        expect(await screen.findByText('Connecting…')).toBeTruthy()
        expect(screen.queryByText(NO_CONTROLLER_FOUND)).toBeNull()

        await act(async () => finishBrowsing())

        expect(await screen.findByText(NO_CONTROLLER_FOUND)).toBeTruthy()
        expect(screen.getByText(ON_RELAY)).toBeTruthy()
    })

    it('leaves out a search that a newer one replaced', async () => {
        const network = new FakeHomeNetwork()
        const held = network.holdAnswers()
        const browses = [[HERE], [ELSEWHERE]]
        const { allowRelay } = await openSettings(await lakeKeys(), {
            network,
            browseLan: async () =>
                (browses.shift() ?? []).map((host) => ({ host })),
            relayAllowed: false,
        })
        await waitFor(() => expect(held).toHaveLength(1))
        await allowRelay()
        await waitFor(() => expect(held).toHaveLength(2))

        await act(async () => held[0]?.())
        expect(screen.queryByText(new RegExp(HERE))).toBeNull()

        await act(async () => held[1]?.())
        expect(
            await screen.findByText(
                `${ELSEWHERE}: Nothing answered at this address`
            )
        ).toBeTruthy()
        expect(screen.queryByText(new RegExp(HERE))).toBeNull()
    })

    it('leaves out a link that a newer search cut short', async () => {
        const mailbox = await lakeKeys()
        mailbox.answer = () => undefined
        const network = lakeAt(HERE, mailbox)
        const { allowRelay } = await openSettings(mailbox, {
            network,
            browsed: [HERE],
            relayAllowed: false,
        })
        await waitFor(() => expect(mailbox.opened).toHaveLength(1))
        const held = network.holdAnswers()
        await allowRelay()
        await waitFor(() => expect(held).toHaveLength(1))

        expect(screen.getByText('Connecting…')).toBeTruthy()
        expect(screen.queryByText(new RegExp(HERE))).toBeNull()
    })
})

describe('Home network in Settings while the app retries', () => {
    beforeEach(() => {
        jest.useFakeTimers()
    })
    afterEach(() => {
        jest.useRealTimers()
    })

    it('keeps the last list until the next search has finished', async () => {
        const network = new FakeHomeNetwork()
        await openSettings(await lakeKeys(), {
            network,
            browsed: [HERE],
            relayReachable: false,
        })
        const nothingAnswered = `${HERE}: Nothing answered at this address`
        expect(await screen.findByText(nothingAnswered)).toBeTruthy()

        network.controller('Studio', [HERE])
        const held = network.holdAnswers()
        await act(() => jest.advanceTimersByTimeAsync(10_000))
        expect(held).toHaveLength(1)
        expect(screen.getByText(nothingAnswered)).toBeTruthy()

        await act(async () => held[0]?.())
        expect(
            await screen.findByText(
                `${HERE}: Another Home’s Controller answered`
            )
        ).toBeTruthy()
        expect(screen.queryByText(nothingAnswered)).toBeNull()

        network.paired('Lake House', HERE, FAKE_HOME_ID, 'hangsUp')
        await act(() => jest.advanceTimersByTimeAsync(10_000))
        await act(async () => held[1]?.())
        expect(
            await screen.findByText(
                `${HERE}: The Controller here answered, but the connection did not finish`
            )
        ).toBeTruthy()
    })
})

describe('The saved IP address in Settings', () => {
    it('connects at a typed address straight away and clears the list', async () => {
        const mailbox = await lakeKeys()
        const network = lakeAt(HERE, mailbox)
        const { app, services } = await openSettings(mailbox, { network })
        await screen.findByText(NO_CONTROLLER_FOUND)
        expect(screen.queryByLabelText('Controller IP address')).toBeNull()

        await fireEvent.press(
            screen.getByRole('button', { name: 'Enter IP address' })
        )
        expect(app.getSegments().at(-1)).toBe('controller-address')
        const address = await screen.findByLabelText('Controller IP address')
        await fireEvent.changeText(address, 'lake')
        await fireEvent.press(
            screen.getByRole('button', { name: 'Use address' })
        )
        expect(
            screen.getByText('Enter an IP address, like 192.168.1.20.')
        ).toBeTruthy()
        expect(services.typedAddressStore.get(FAKE_HOME_ID)).toBeNull()

        await fireEvent.changeText(address, HERE)
        await fireEvent.press(
            screen.getByRole('button', { name: 'Use address' })
        )

        expect(await screen.findByText(ON_HOME_NETWORK)).toBeTruthy()
        expect(app.getSegments().at(-1)).toBe('settings')
        expect(screen.getByText(`Also looking at ${HERE}`)).toBeTruthy()
        expect(screen.queryByText(NO_CONTROLLER_FOUND)).toBeNull()
        expect(services.typedAddressStore.get(FAKE_HOME_ID)).toBe(HERE)
    })

    it('says the saved address failed while discovery connects anyway', async () => {
        const mailbox = await lakeKeys()
        const network = lakeAt(HERE, mailbox)
        network.controller('Studio', [ELSEWHERE])
        await openSettings(mailbox, {
            network,
            browsed: [ELSEWHERE, HERE],
            saved: SAVED,
        })

        expect(await screen.findByText(ON_HOME_NETWORK)).toBeTruthy()
        expect(
            screen.getByText(
                `${SAVED} (typed): Nothing answered at this address`
            )
        ).toBeTruthy()
        expect(screen.queryByText(new RegExp(`^${ELSEWHERE}`))).toBeNull()

        network.goSilent(HERE)
        await act(async () => network.closeLinks())

        expect(await screen.findByText(ON_RELAY)).toBeTruthy()
        expect(screen.queryByText(/Nothing answered/)).toBeNull()
        expect(screen.queryByText(NO_CONTROLLER_FOUND)).toBeNull()
    })

    it('goes back to discovery once the address is forgotten', async () => {
        const mailbox = await lakeKeys()
        const browsed: string[] = []
        const { services } = await openSettings(mailbox, {
            network: lakeAt(HERE, mailbox),
            browsed,
            saved: SAVED,
        })
        await screen.findByText(
            `${SAVED} (typed): Nothing answered at this address`
        )

        browsed.push(HERE)
        await fireEvent.press(
            screen.getByRole('button', { name: 'Forget address' })
        )

        expect(await screen.findByText(ON_HOME_NETWORK)).toBeTruthy()
        expect(screen.queryByText(new RegExp(SAVED))).toBeNull()
        expect(
            screen.getByRole('button', { name: 'Enter IP address' })
        ).toBeTruthy()
        expect(services.typedAddressStore.get(FAKE_HOME_ID)).toBeNull()
    })
})
