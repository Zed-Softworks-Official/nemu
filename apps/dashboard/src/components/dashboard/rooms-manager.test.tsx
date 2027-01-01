import { FakeController } from '@nemu/controller/testing'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { RoomsManager } from './rooms-manager'

function rooms(options: { lanReachable?: boolean } = {}) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
        ...options,
    })
    renderWithController(<RoomsManager />, controller)
    return controller
}

it('asks for the Home network only once it knows it is away', async () => {
    rooms({ lanReachable: false })
    expect(
        screen.queryByText('Connect to your Home network')
    ).not.toBeInTheDocument()
    expect(
        await screen.findByText('Connect to your Home network')
    ).toBeInTheDocument()
})

it('says when a change went through but the Rooms could not be refreshed', async () => {
    const controller = rooms()
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('New Room name'), 'Attic')
    controller.roomsAvailable = false
    await user.click(screen.getByRole('button', { name: 'Create Room' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t refresh the Rooms'
    )
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled()

    act(() => {
        controller.roomsAvailable = true
    })
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Attic')).toBeInTheDocument()
    await waitFor(() =>
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    )
})
