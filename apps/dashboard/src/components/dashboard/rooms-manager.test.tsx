import { FakeController } from '@nemu/controller/testing'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { RoomsManager } from './rooms-manager'

function rooms(
    options: { lanReachable?: boolean; relayReachable?: boolean } = {}
) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
        ...options,
    })
    renderWithController(<RoomsManager />, controller)
    return controller
}

afterEach(() => {
    vi.useRealTimers()
})

it('keeps the last known Rooms and turns changes off when the Controller is lost', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = rooms()
    await screen.findByText('Den')
    controller.goOffline()
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(
        await screen.findByText('Can’t reach the Controller')
    ).toBeInTheDocument()
    expect(screen.getByText('Den')).toHaveClass('text-muted-foreground')
    for (const name of ['Rename', 'Delete']) {
        expect(screen.getByRole('button', { name })).toBeDisabled()
    }
})

it('says the Rooms can’t be shown when none were ever loaded', async () => {
    rooms({ lanReachable: false, relayReachable: false })
    expect(
        await screen.findByText('Rooms appear here once it can be reached.')
    ).toBeInTheDocument()
})

it('says when a change went through but the Rooms could not be refreshed', async () => {
    const controller = rooms()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Rename' }))
    const name = screen.getByLabelText('Room name')
    await user.clear(name)
    await user.type(name, 'Attic')
    controller.roomsAvailable = false
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t refresh the Rooms'
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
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

it('says why a Room wasn’t renamed, and keeps the typed name', async () => {
    const controller = rooms()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Rename' }))
    controller.rooms = []
    await user.type(screen.getByLabelText('Room name'), ' 2')
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    const dialog = screen.getByRole('dialog', { name: 'Rename Room' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'Couldn’t rename the Room'
    )
    expect(within(dialog).getByLabelText('Room name')).toHaveValue('Den 2')
})
