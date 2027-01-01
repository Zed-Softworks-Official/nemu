import { FakeController, FakeTransport } from '@nemu/controller/testing'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { DevicePairingWizard } from './device-pairing-wizard'

vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn() }),
}))

describe('Adding a Matter Device from the dashboard', () => {
    it('is not offered over Relay, and sends nothing', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
            lanReachable: false,
        })
        renderWithController(<DevicePairingWizard />, controller)
        const user = userEvent.setup()
        await user.click(await screen.findByRole('button', { name: /Matter/ }))
        expect(
            await screen.findByText(/only be added on your Home network/)
        ).toBeInTheDocument()
        expect(controller.commissioningRequests).toEqual([])
    })

    it('starts on the Home network', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        })
        renderWithController(<DevicePairingWizard />, controller)
        const user = userEvent.setup()
        await user.click(await screen.findByRole('button', { name: /Matter/ }))
        expect(
            await screen.findByRole('button', { name: 'Next' })
        ).toBeInTheDocument()
    })
})

describe('Commissioning a Matter Device from the dashboard', () => {
    it('shows each commissioning step the Controller reports', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        })
        renderWithController(<DevicePairingWizard />, controller)
        const user = userEvent.setup()
        await user.click(await screen.findByRole('button', { name: /Matter/ }))
        await user.click(await screen.findByRole('button', { name: 'Next' }))
        await user.click(
            await screen.findByRole('button', { name: 'Enter a code instead' })
        )
        await user.type(screen.getByLabelText('Pairing code'), '34970112332')
        await user.click(screen.getByRole('button', { name: 'Next' }))
        await user.click(
            await screen.findByRole('button', {
                name: 'Already on this network',
            })
        )
        await waitFor(() =>
            expect(controller.matterCommissioning).not.toBeNull()
        )

        act(() =>
            controller.commissioningStep({
                status: 'active',
                step: 'verifying',
            })
        )

        const current = await screen.findByText(
            'Checking the Device is genuine'
        )
        expect(current.closest('li')).toHaveAttribute('aria-current', 'step')
        expect(
            screen.getByText('Connecting securely').closest('li')
        ).not.toHaveAttribute('aria-current')
    })
})

function wizard(
    options: { lanReachable?: boolean; relayReachable?: boolean } = {}
) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
        ...options,
    })
    renderWithController(<DevicePairingWizard />, controller)
    return controller
}

describe('Adding a Zigbee Device from the dashboard', () => {
    it('searches over Relay and can be cancelled', async () => {
        const controller = wizard({ lanReachable: false })
        const user = userEvent.setup()
        await user.click(await screen.findByRole('button', { name: /Zigbee/ }))
        const start = screen.getByRole('button', { name: 'Start searching' })
        await waitFor(() => expect(start).toBeEnabled())
        await user.click(start)
        expect(
            await screen.findByText(/accepts new Zigbee Devices for 3:00/)
        ).toBeInTheDocument()
        expect(controller.zigbeeJoinOpenFor).toBe(180)

        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(controller.zigbeeJoinOpenFor).toBe(0))
        expect(
            screen.getByRole('button', { name: /Matter/ })
        ).toBeInTheDocument()
    })

    it('stays cancelled when the Controller refuses after Cancel', async () => {
        let refuse = (_error: Error) => {}
        const permitJoin = vi
            .spyOn(FakeTransport.prototype, 'permitJoin')
            .mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        refuse = reject
                    })
            )
        wizard()
        const user = userEvent.setup()
        await user.click(await screen.findByRole('button', { name: /Zigbee/ }))
        const start = screen.getByRole('button', { name: 'Start searching' })
        await waitFor(() => expect(start).toBeEnabled())
        await user.click(start)
        await waitFor(() => expect(permitJoin).toHaveBeenCalledWith(180))
        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        await act(async () => refuse(new Error('The Zigbee radio is off.')))
        expect(screen.queryByText('The Zigbee radio is off.')).toBeNull()
        expect(
            screen.getByRole('button', { name: /Matter/ })
        ).toBeInTheDocument()
        permitJoin.mockRestore()
    })

    it('can’t start, and says why, while the Controller can’t be reached', async () => {
        wizard({ lanReachable: false, relayReachable: false })
        const user = userEvent.setup()
        await user.click(await screen.findByRole('button', { name: /Zigbee/ }))
        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Start searching' })
        ).toBeDisabled()
    })
})

it('keeps a joined Device’s Room as it is when the Rooms fail to load', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = wizard()
    controller.roomsAvailable = false
    await screen.findByRole('button', { name: /Zigbee/ })
    fireEvent.click(screen.getByRole('button', { name: /Zigbee/ }))
    const start = screen.getByRole('button', { name: 'Start searching' })
    await waitFor(() => expect(start).toBeEnabled())
    fireEvent.click(start)
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    controller.devices = [
        {
            id: 'plug',
            name: 'Plug',
            type: 'switch',
            protocol: 'zigbee',
            externalId: 'plug-ext',
            roomId: 'den',
            online: true,
            state: {},
        },
    ]
    await act(() => vi.advanceTimersByTimeAsync(2_000))
    fireEvent.click(await screen.findByRole('button', { name: 'Set up Plug' }))
    expect(
        await screen.findByRole('button', { name: 'Unknown' })
    ).toBeDisabled()

    controller.roomsAvailable = true
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Den' })).toBeEnabled()
    vi.useRealTimers()
})
