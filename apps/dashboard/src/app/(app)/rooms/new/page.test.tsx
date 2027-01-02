import { FakeController } from '@nemu/controller/testing'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import RoomsPage from '../page'
import NewRoomPage from './page'

vi.mock('@clerk/nextjs/server', () => ({
    auth: { protect: async () => ({}) },
}))

const push = vi.hoisted(() => vi.fn<(path: string) => void>())
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push }),
}))

beforeEach(() => {
    push.mockReset()
})

function home(options: { lanReachable?: boolean } = {}) {
    return new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
        ...options,
    })
}

async function renderNewRoom(controller: FakeController) {
    const page = renderWithController(await NewRoomPage(), controller)
    return { page, user: userEvent.setup() }
}

const create = () => screen.getByRole('button', { name: 'Create Room' })

describe.each([
    ['a Local link', true],
    ['the Relay', false],
])('New Room over %s', (_path, lanReachable) => {
    it('creates the Room, then goes back to the Rooms', async () => {
        const controller = home({ lanReachable })
        const { user } = await renderNewRoom(controller)
        expect(screen.getByRole('link', { name: 'All Rooms' })).toHaveAttribute(
            'href',
            '/rooms'
        )
        expect(create()).toBeDisabled()

        await user.type(screen.getByLabelText('Room name'), ' Attic ')
        await user.click(create())

        await waitFor(() => expect(push).toHaveBeenCalledWith('/rooms'))
        expect(controller.rooms.map(({ name }) => name)).toEqual([
            'Den',
            'Attic',
        ])
        expect(controller.setupRequests).toEqual([
            { type: 'createRoom', via: lanReachable ? 'lan' : 'relay' },
        ])
    })
})

describe('New Room', () => {
    it('doesn’t call the Room lost when the Rooms can’t be read after it', async () => {
        const controller = home()
        const { page, user } = await renderNewRoom(controller)
        await user.type(screen.getByLabelText('Room name'), 'Attic')
        controller.roomsAvailable = false
        await user.click(create())
        await waitFor(() => expect(push).toHaveBeenCalledWith('/rooms'))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()

        page.unmount()
        renderWithController(await RoomsPage(), controller)
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t load the Rooms'
        )
        act(() => {
            controller.roomsAvailable = true
        })
        await user.click(screen.getByRole('button', { name: 'Try again' }))
        expect(await screen.findByText('Attic')).toBeInTheDocument()
    })

    it('stays with the typed name when the Controller refuses', async () => {
        const controller = home()
        const { user } = await renderNewRoom(controller)
        await user.type(screen.getByLabelText('Room name'), 'Attic')
        await waitFor(() => expect(create()).toBeEnabled())
        controller.goOffline()
        await user.click(create())

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t create the Room'
        )
        expect(screen.getByLabelText('Room name')).toHaveValue('Attic')
        expect(push).not.toHaveBeenCalled()
    })

    it('says the Controller can’t be reached, and creates nothing', async () => {
        const controller = home()
        controller.goOffline()
        const { user } = await renderNewRoom(controller)

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        await user.type(screen.getByLabelText('Room name'), 'Attic')
        expect(create()).toBeDisabled()
    })
})
