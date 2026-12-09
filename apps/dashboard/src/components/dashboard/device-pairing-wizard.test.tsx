import { FakeController } from '@nemu/controller/testing'
import { act, screen, waitFor } from '@testing-library/react'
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
        await user.click(
            await screen.findByRole('button', { name: /Works with Matter/ })
        )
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
        await user.click(
            await screen.findByRole('button', { name: /Works with Matter/ })
        )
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
        await user.click(
            await screen.findByRole('button', { name: /Works with Matter/ })
        )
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
