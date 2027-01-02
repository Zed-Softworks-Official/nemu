import { renameCopy } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { RenameDialog } from './edit-dialog'

async function openRename(onRename: (name: string) => Promise<void>) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
    })
    renderWithController(
        <>
            <Reconnect />
            <RenameDialog
                copy={renameCopy.room}
                failed="Couldn’t rename the Room"
                name="Den"
                onRename={onRename}
                trigger={<button type="button">Rename</button>}
            />
        </>,
        controller
    )
    await screen.findByText('Reconnect via lan')
    const user = userEvent.setup()
    await user.click(trigger())
    return { controller, user }
}

const trigger = () => screen.getByRole('button', { name: 'Rename' })
const dialog = () => screen.getByRole('dialog', { name: 'Rename Room' })
const field = () => screen.getByLabelText('Room name')
const save = () => within(dialog()).getByRole('button', { name: 'Save name' })

it('starts from the saved name, saves it, closes and returns to its button', async () => {
    const onRename = vi.fn(async () => {})
    const { user } = await openRename(onRename)
    expect(field()).toHaveValue('Den')
    expect(field()).toHaveFocus()

    await user.clear(field())
    expect(save()).toBeDisabled()
    await user.type(field(), ' Study {Enter}')

    await waitFor(() =>
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )
    expect(onRename).toHaveBeenCalledExactlyOnceWith('Study')
    await waitFor(() => expect(trigger()).toHaveFocus())
})

it('sends nothing when the name is the same', async () => {
    const onRename = vi.fn(async () => {})
    const { user } = await openRename(onRename)
    await user.click(save())

    await waitFor(() =>
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )
    expect(onRename).not.toHaveBeenCalled()
})

it('drops the draft on Cancel, and starts from the saved name again', async () => {
    const onRename = vi.fn(async () => {})
    const { user } = await openRename(onRename)
    await user.type(field(), ' 2')
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(trigger()).toHaveFocus())

    await user.click(trigger())
    expect(field()).toHaveValue('Den')
    expect(onRename).not.toHaveBeenCalled()
})

it('can’t close while saving, and keeps the draft when saving fails', async () => {
    let refuse = (_cause: Error) => {}
    const { user } = await openRename(
        () =>
            new Promise((_resolve, reject) => {
                refuse = reject
            })
    )
    await user.type(field(), ' 2{Enter}')
    expect(
        within(dialog()).getByRole('button', { name: 'Saving…' })
    ).toBeDisabled()
    expect(
        within(dialog()).getByRole('button', { name: 'Cancel' })
    ).toBeDisabled()
    expect(dialog()).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    await user.click(within(dialog()).getByRole('button', { name: 'Close' }))
    expect(field()).toHaveValue('Den 2')

    refuse(new Error('That name is taken.'))
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
        'Couldn’t rename the RoomThat name is taken.'
    )
    expect(field()).toHaveValue('Den 2')
    expect(save()).toBeEnabled()

    await user.keyboard('{Escape}')
    await user.click(trigger())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(field()).toHaveValue('Den')
})

it('keeps the draft and turns saving off while the Controller is lost', async () => {
    const { controller, user } = await openRename(async () => {})
    await user.type(field(), ' 2')
    controller.goOffline()
    fireEvent.click(screen.getByText('Reconnect via lan'))

    expect(
        await within(dialog()).findByText('Can’t reach the Controller')
    ).toBeInTheDocument()
    expect(save()).toBeDisabled()
    expect(field()).toHaveValue('Den 2')
})
