import { FakeController, FakeTransport } from '@nemu/controller/testing'
import type { ControllerNetwork } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateGate } from '~/components/update-gate'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { optionNames } from '~/test/select-testing'
import { ControllerNetworkSettings } from './controller-network-settings'

const PASSWORD = 'warm-embers'
const JOIN = 'Join a Wi-Fi network'
const JOINING = 'Joining Hearth…'
const JOINED = 'The Controller is on Hearth'
const ROLLED_BACK = 'Couldn’t join Hearth'

type HomeOptions = Partial<ConstructorParameters<typeof FakeController>[0]>

function home(options: HomeOptions = {}): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        role: 'owner',
        ...options,
    })
    controller.releaseStatus = {
        platformVersion: '2026.11.0',
        channel: 'stable',
        newerReleaseAvailable: false,
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
    }
    controller.useNemuOsNetwork()
    return controller
}

function onWifi(options: HomeOptions = {}): FakeController {
    const controller = home(options)
    controller.startWifiChange({ ssid: 'Hearth', password: PASSWORD })
    controller.finishWifiJoin()
    controller.keepWifi('wifi-change-1')
    return controller
}

function turnSupportAccessOn(controller: FakeController): FakeController {
    if (!controller.releaseStatus) throw new Error('No Release status')
    controller.releaseStatus.os = {
        osVersion: '0.3.0',
        board: 'pi5',
        osRelease: { result: 'noneToInstall' },
        updateWindow: { start: '03:00', end: '05:00', timezone: 'UTC' },
        supportAccess: true,
    }
    return controller
}

function renderNetwork(controller: FakeController) {
    return renderWithController(
        <UpdateGate>
            <ControllerNetworkSettings />
            <Reconnect />
        </UpdateGate>,
        controller
    )
}

async function pass(ms: number) {
    await act(() => vi.advanceTimersByTimeAsync(ms))
}

const people = () =>
    userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) })

const button = (name: string) => screen.getByRole('button', { name })

async function rows(): Promise<[HTMLElement, HTMLElement]> {
    const [ethernet, wifi] = await screen.findAllByRole('listitem')
    if (!ethernet || !wifi) throw new Error('Two connections are expected')
    return [ethernet, wifi]
}

async function enabled(name: string) {
    await waitFor(() => expect(button(name)).toBeEnabled())
    return button(name)
}

async function openForm(name = JOIN) {
    fireEvent.click(await waitFor(() => enabled(name)))
    return await screen.findByRole('combobox', { name: 'Network' })
}

async function pick(ssid: string) {
    const user = people()
    await user.click(await openForm())
    await user.click(
        await screen.findByRole('option', { name: new RegExp(`^${ssid}`) })
    )
}

async function joinHearth(password = PASSWORD) {
    await pick('Hearth')
    fireEvent.change(screen.getByLabelText('Password'), {
        target: { value: password },
    })
    await act(async () => fireEvent.click(button('Join')))
}

const readNetwork = FakeTransport.prototype.getControllerNetwork

beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers({
        toFake: [
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'Date',
        ],
        shouldAdvanceTime: true,
    })
})

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe('Reading the connections', () => {
    it('shows each connection with its address, network name and signal', async () => {
        renderNetwork(onWifi())

        const [ethernet, wifi] = await rows()
        expect(ethernet).toHaveTextContent('Ethernet')
        expect(ethernet).toHaveTextContent('192.168.1.20')
        expect(within(ethernet).getByText('Connected')).toBeInTheDocument()
        expect(wifi).toHaveTextContent('Wi-Fi')
        expect(wifi).toHaveTextContent('Hearth · Signal 82%')
        expect(wifi).toHaveTextContent('192.168.1.57')
        expect(within(wifi).getByText('Connected')).toBeInTheDocument()
    })

    it('says when a connection is off, has no address, or its saved network is away', async () => {
        const controller = home()
        const network = controller.requireControllerNetwork()
        network.savedWifi = { ssid: 'Hearth', canForget: true }
        for (const connection of network.connections) connection.addresses = []
        renderNetwork(controller)

        const [ethernet, wifi] = await rows()
        expect(ethernet).toHaveTextContent('No address yet')
        expect(within(wifi).getByText('Not connected')).toBeInTheDocument()
        expect(
            screen.getByText(
                'Hearth is saved, and the Controller isn’t connected to it.'
            )
        ).toBeInTheDocument()
    })

    it('shows nothing on a Controller without nemuOS', async () => {
        const controller = home()
        controller.controllerNetwork = { available: false }
        renderNetwork(controller)

        expect(screen.getByText('Controller network')).toBeInTheDocument()
        await waitFor(() =>
            expect(
                screen.queryByText('Controller network')
            ).not.toBeInTheDocument()
        )
    })

    it('says so when the first read fails, and reads again', async () => {
        const read = vi
            .spyOn(FakeTransport.prototype, 'getControllerNetwork')
            .mockRejectedValue(new Error('raw socket text'))
        renderNetwork(home())

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t load the Controller network'
        )
        expect(screen.queryByText(/raw socket text/)).not.toBeInTheDocument()

        read.mockImplementation(readNetwork)
        fireEvent.click(button('Try again'))
        expect(await screen.findByText('192.168.1.20')).toBeInTheDocument()
    })

    it('keeps the last values when a later read fails, and says they are old', async () => {
        const controller = home()
        renderNetwork(controller)
        await screen.findByText('192.168.1.20')

        vi.spyOn(
            FakeTransport.prototype,
            'getControllerNetwork'
        ).mockRejectedValue(new Error('raw socket text'))
        act(() => controller.goOffline())
        fireEvent.click(button('Reconnect via lan'))
        fireEvent.click(await screen.findByText('Reconnect via offline'))
        controller.lanReachable = true

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t refresh the Controller network'
        )
        expect(screen.getByText('192.168.1.20')).toBeInTheDocument()
        expect(screen.getByText('Last known')).toBeInTheDocument()
        expect(button(JOIN)).toBeDisabled()
    })

    it('keeps the last values and turns the controls off while offline', async () => {
        const controller = onWifi()
        renderNetwork(controller)
        await enabled('Change Wi-Fi network')
        expect(screen.getByText(JOINED)).toBeInTheDocument()

        act(() => controller.goOffline())
        fireEvent.click(button('Reconnect via lan'))
        await screen.findByText('Reconnect via offline')

        expect(screen.getByText('Last known')).toBeInTheDocument()
        expect(screen.getByText('192.168.1.57')).toBeInTheDocument()
        expect(button('Change Wi-Fi network')).toBeDisabled()
        expect(button('Forget')).toBeDisabled()
        expect(screen.queryByText(JOINED)).not.toBeInTheDocument()
    })

    it('promises the connections later when it opens offline', async () => {
        const controller = home()
        controller.goOffline()
        renderNetwork(controller)

        expect(
            await screen.findByText(
                'The Controller’s connections appear here once it can be reached.'
            )
        ).toBeInTheDocument()
        expect(screen.queryByText('Joining')).not.toBeInTheDocument()
    })
})

describe('Joining a Wi-Fi network', () => {
    it('counts down, confirms by itself and says the cable can go', async () => {
        const controller = home()
        renderNetwork(controller)
        await joinHearth()

        expect(screen.getByText(JOINING)).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Join' })
        ).not.toBeInTheDocument()
        expect(controller.wifiConfirmations).toEqual([])

        controller.finishWifiJoin()
        await pass(1_500)

        expect(await screen.findByText(JOINED)).toBeInTheDocument()
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText('192.168.1.57')).toBeInTheDocument()
        expect(screen.queryByText(JOINING)).not.toBeInTheDocument()
        expect(button('Change Wi-Fi network')).toBeInTheDocument()
    })

    it('closes its dialog once the change starts, and keeps following it to the end', async () => {
        const controller = home()
        renderNetwork(controller)
        await pick('Hearth')
        expect(screen.getByRole('dialog', { name: JOIN })).toBeInTheDocument()
        fireEvent.change(screen.getByLabelText('Password'), {
            target: { value: PASSWORD },
        })
        await act(async () => fireEvent.click(button('Join')))

        await waitFor(() =>
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        )
        await waitFor(() =>
            expect(screen.getByRole('region', { name: 'Wi-Fi' })).toHaveFocus()
        )
        controller.finishWifiJoin()
        await pass(1_500)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
    })

    it('still confirms a change whose answer was lost, after its dialog is closed', async () => {
        const controller = home()
        const send = FakeTransport.prototype.joinControllerWifi
        vi.spyOn(
            FakeTransport.prototype,
            'joinControllerWifi'
        ).mockImplementation(async function (this: FakeTransport, request) {
            await send.call(this, request)
            throw new Error('raw socket text')
        })
        const read = vi
            .spyOn(FakeTransport.prototype, 'getControllerNetwork')
            .mockImplementation(readNetwork)
        renderNetwork(controller)
        await pick('Hearth')
        fireEvent.change(screen.getByLabelText('Password'), {
            target: { value: PASSWORD },
        })
        read.mockImplementation(() => new Promise<ControllerNetwork>(() => {}))
        await act(async () => fireEvent.click(button('Join')))

        const dialog = screen.getByRole('dialog', { name: JOIN })
        expect(
            await within(dialog).findByText('The Controller didn’t answer')
        ).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

        controller.finishWifiJoin()
        read.mockImplementation(readNetwork)
        await pass(12_000)
        expect(await screen.findByText(JOINED)).toBeInTheDocument()
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
    })

    it('stays open while it sends, and returns to its button on Cancel', async () => {
        let refuse = (_cause: Error) => {}
        vi.spyOn(
            FakeTransport.prototype,
            'joinControllerWifi'
        ).mockImplementation(
            () =>
                new Promise((_resolve, reject) => {
                    refuse = reject
                })
        )
        renderNetwork(home())
        await joinHearth()
        expect(button('Cancel')).toBeDisabled()
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
        fireEvent.click(button('Close'))
        expect(screen.getByRole('dialog', { name: JOIN })).toBeInTheDocument()

        await act(async () => refuse(new Error('raw socket text')))
        fireEvent.click(await enabled('Cancel'))
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        await waitFor(() => expect(button(JOIN)).toHaveFocus())
    })

    it('does not confirm before a fresh answer, and keeps counting meanwhile', async () => {
        const controller = home()
        renderNetwork(controller)
        await pick('Hearth')
        fireEvent.change(screen.getByLabelText('Password'), {
            target: { value: PASSWORD },
        })
        const read = vi
            .spyOn(FakeTransport.prototype, 'getControllerNetwork')
            .mockImplementation(() => new Promise<ControllerNetwork>(() => {}))
        await act(async () => fireEvent.click(button('Join')))
        controller.finishWifiJoin()

        await pass(20_000)
        expect(read).toHaveBeenCalled()
        expect(controller.wifiConfirmations).toEqual([])
        expect(screen.getByText(JOINING)).toBeInTheDocument()
        expect(
            screen.getAllByText(/It goes back by itself in (6\d|70) s\./)[0]
        ).toBeInTheDocument()

        read.mockImplementation(readNetwork)
        await pass(12_000)
        expect(await screen.findByText(JOINED)).toBeInTheDocument()
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
    })

    it('keeps the countdown on screen while the connection is lost, then over the Relay', async () => {
        const controller = home()
        renderNetwork(controller)
        await joinHearth()

        act(() => controller.goOffline())
        fireEvent.click(button('Reconnect via lan'))
        await screen.findByText('Reconnect via offline')
        await pass(5_000)
        expect(screen.getByText(JOINING)).toBeInTheDocument()

        controller.finishWifiJoin()
        controller.relayReachable = true
        fireEvent.click(screen.getByText(/^Reconnect via/))
        await screen.findByText('Reconnect via relay')
        await pass(5_000)
        expect(screen.getByText(JOINING)).toBeInTheDocument()
        expect(controller.wifiConfirmations).toEqual([])

        controller.lanReachable = true
        fireEvent.click(screen.getByText('Reconnect via relay'))
        await screen.findByText('Reconnect via lan')
        await pass(3_000)
        expect(await screen.findByText(JOINED)).toBeInTheDocument()
    })

    it('announces the countdown when it turns a corner, not every second', async () => {
        const controller = home()
        const { container } = renderNetwork(controller)
        await joinHearth()
        const spoken = container.querySelector('output')
        const first = spoken?.textContent
        expect(first).toContain(JOINING)

        const running = controller.requireControllerNetwork().change
        if (!running) throw new Error('No change is running')
        running.secondsLeft = 71
        await pass(1_500)
        expect(screen.getByText(/goes back by itself in 7[01] s/)).toBeVisible()
        expect(spoken?.textContent).toBe(first)
        expect(
            screen.getByText(JOINING).closest('[data-slot=notice]')
        ).toHaveAttribute('aria-live', 'off')

        act(() => controller.goOffline())
        await pass(3_000)
        expect(spoken?.textContent).toContain('Looking for the Controller')
    })

    it('says the Controller went back when nothing confirmed, until dismissed', async () => {
        const controller = home()
        renderNetwork(controller)
        await joinHearth()
        controller.rollBackWifi('notConfirmed')
        await pass(1_500)

        expect(await screen.findByRole('alert')).toHaveTextContent(
            `${ROLLED_BACK}Nemu couldn’t reach the Controller there in time.`
        )
        expect(screen.getByRole('alert')).toHaveTextContent(
            'The Controller is back on its previous connection.'
        )
        fireEvent.click(button('Dismiss'))
        expect(screen.queryByText(ROLLED_BACK)).not.toBeInTheDocument()
        expect(button(JOIN)).toBeEnabled()
    })

    it('says the password is wrong without showing it', async () => {
        const controller = home()
        renderNetwork(controller)
        await joinHearth('not-the-one')
        controller.finishWifiJoin()
        await pass(1_500)

        expect(await screen.findByRole('alert')).toHaveTextContent(
            `${ROLLED_BACK}The password is wrong.`
        )
        expect(document.body.innerHTML).not.toContain('not-the-one')
    })

    it('forgets the password the moment the request is sent', async () => {
        let refuse = (_cause: Error) => {}
        const join = vi
            .spyOn(FakeTransport.prototype, 'joinControllerWifi')
            .mockImplementation(
                () =>
                    new Promise((_resolve, reject) => {
                        refuse = reject
                    })
            )
        renderNetwork(home())
        await joinHearth()

        expect(join).toHaveBeenCalledWith({
            ssid: 'Hearth',
            password: PASSWORD,
        })
        expect(button('Joining…')).toBeDisabled()
        expect(screen.getByLabelText('Password')).toHaveValue('')

        await act(async () => refuse(new Error(`bad psk ${PASSWORD}`)))
        expect(
            await screen.findByText('The Controller didn’t answer')
        ).toBeInTheDocument()
        expect(screen.getByLabelText('Password')).toHaveValue('')
        expect(document.body.innerHTML).not.toContain(PASSWORD)
    })

    it('keeps the password field away from password managers', async () => {
        renderNetwork(home())
        await pick('Hearth')

        const field = screen.getByLabelText('Password')
        expect(field).toHaveAttribute('type', 'text')
        expect(field).toHaveAttribute('autocomplete', 'off')
        expect(field).toHaveAttribute('spellcheck', 'false')
        expect(field).toHaveClass('[-webkit-text-security:disc]')
    })

    it('asks an open network for no password', async () => {
        const controller = home()
        const join = vi.spyOn(FakeTransport.prototype, 'joinControllerWifi')
        renderNetwork(controller)
        await pick('Porch guest')

        expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
        await act(async () => fireEvent.click(button('Join')))
        expect(join).toHaveBeenCalledWith({ ssid: 'Porch guest' })
        expect(screen.getByText('Joining Porch guest…')).toBeInTheDocument()
    })

    it('says why the Controller refuses while a Device is being added', async () => {
        const controller = home()
        controller.deviceBeingAdded = true
        renderNetwork(controller)
        await joinHearth()

        const dialog = screen.getByRole('dialog', { name: JOIN })
        expect(await within(dialog).findByRole('alert')).toHaveTextContent(
            'A Device is being added. Try again after it.'
        )
        expect(
            within(dialog).getByRole('combobox', { name: 'Network' })
        ).toHaveTextContent('Hearth')
    })

    it('looks again when no network is in reach', async () => {
        const controller = home()
        const inReach = controller.wifiInReach
        controller.wifiInReach = []
        renderNetwork(controller)
        fireEvent.click(await waitFor(() => enabled(JOIN)))

        expect(
            await screen.findByText('No Wi-Fi networks found')
        ).toBeInTheDocument()
        controller.wifiInReach = inReach
        fireEvent.click(button('Look again'))
        const networks = await screen.findByRole('combobox', {
            name: 'Network',
        })
        expect(await optionNames(people(), networks)).toEqual([
            'Hearth · Signal 82%',
            'Porch guest · Signal 41%',
        ])
    })

    it('says when it could not look for networks', async () => {
        vi.spyOn(
            FakeTransport.prototype,
            'listControllerWifiNetworks'
        ).mockRejectedValueOnce(new Error('raw scan text'))
        renderNetwork(home())
        fireEvent.click(await waitFor(() => enabled(JOIN)))

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t look for Wi-Fi networks'
        )
        expect(screen.queryByText(/raw scan text/)).not.toBeInTheDocument()
        fireEvent.click(button('Try again'))
        expect(
            await screen.findByRole('combobox', { name: 'Network' })
        ).toBeInTheDocument()
    })
})

describe('A Controller without Wi-Fi', () => {
    it('offers no network to join', async () => {
        const controller = home()
        controller.requireControllerNetwork().connections.pop()
        renderNetwork(controller)
        await screen.findByText('192.168.1.20')
        await pass(100)
        expect(screen.queryByText(JOIN)).not.toBeInTheDocument()
    })
})

describe('Forgetting the network', () => {
    it('asks first, then forgets it', async () => {
        const controller = onWifi()
        renderNetwork(controller)
        fireEvent.click(await waitFor(() => enabled('Forget')))
        const dialog = screen.getByRole('alertdialog', {
            name: 'Forget Hearth?',
        })
        expect(controller.requireControllerNetwork().savedWifi).not.toBeNull()

        await act(async () =>
            fireEvent.click(
                within(dialog).getByRole('button', { name: 'Forget' })
            )
        )
        expect(await screen.findByText(JOIN)).toBeInTheDocument()
        expect(controller.requireControllerNetwork().savedWifi).toBeNull()
        expect(screen.queryByText('Forget')).not.toBeInTheDocument()
    })

    it('is not offered for the only connection, and says why', async () => {
        const controller = onWifi()
        controller.unplugEthernet()
        renderNetwork(controller)

        expect(
            await screen.findByText(
                'This is the Controller’s only connection. Plug in Ethernet to forget it.'
            )
        ).toBeInTheDocument()
        expect(screen.queryByText('Forget')).not.toBeInTheDocument()
        expect(screen.queryByText(JOINED)).not.toBeInTheDocument()

        controller.plugEthernetIn()
        await pass(5_000)
        expect(button('Forget')).toBeEnabled()
    })

    it('says why when the Controller refuses', async () => {
        const controller = onWifi()
        renderNetwork(controller)
        fireEvent.click(await waitFor(() => enabled('Forget')))
        controller.unplugEthernet()
        await act(async () =>
            fireEvent.click(
                within(screen.getByRole('alertdialog')).getByRole('button', {
                    name: 'Forget',
                })
            )
        )
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t forget the Wi-Fi network'
        )
    })
})

describe('Who can change it', () => {
    it('shows a Member the connections and no controls', async () => {
        renderNetwork(onWifi({ role: 'member' }))

        expect(
            await screen.findByText('Only Owners can change Controller Wi-Fi.')
        ).toBeInTheDocument()
        expect(screen.getByText('Hearth · Signal 82%')).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: /Wi-Fi|Forget/ })
        ).not.toBeInTheDocument()
    })

    it('shows a Member the countdown and never confirms for them', async () => {
        const controller = home({ role: 'member' })
        controller.startWifiChange({ ssid: 'Hearth', password: PASSWORD })
        controller.finishWifiJoin()
        renderNetwork(controller)

        expect(await screen.findByText(JOINING)).toBeInTheDocument()
        await pass(3_000)
        expect(controller.wifiConfirmations).toEqual([])
    })

    it('is read-only over the Relay and points to the Home network', async () => {
        renderNetwork(onWifi({ lanReachable: false }))

        expect(
            await screen.findByText(
                /^Connect to your Home network to change Controller Wi-Fi\./
            )
        ).toBeInTheDocument()
        expect(screen.getByText('Hearth · Signal 82%')).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: /Wi-Fi|Forget/ })
        ).not.toBeInTheDocument()
    })
})

describe('Support access', () => {
    it.each([
        'owner',
        'member',
    ] as const)('warns an %s while it is on', async (role) => {
        renderNetwork(turnSupportAccessOn(home({ role })))
        expect(
            await screen.findByText('Support access is on')
        ).toBeInTheDocument()
    })

    it('says nothing while it is off', async () => {
        renderNetwork(home())
        await screen.findByText('192.168.1.20')
        expect(
            screen.queryByText('Support access is on')
        ).not.toBeInTheDocument()
    })
})
