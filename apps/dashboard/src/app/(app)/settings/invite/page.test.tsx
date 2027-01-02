import { ControllerConnection } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { HouseholdMember } from '@nemu/protocol'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import InvitePage from './page'

vi.mock('@clerk/nextjs/server', () => ({
    auth: { protect: async () => ({}) },
}))

vi.mock('next/navigation', () => ({
    usePathname: () => '/settings/invite',
    useSearchParams: () => new URLSearchParams(),
}))

afterEach(() => {
    vi.restoreAllMocks()
})

function home(role: 'owner' | 'member' = 'owner') {
    return new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        role,
    })
}

const CLEO: HouseholdMember = {
    id: 'member-cleo',
    userId: null,
    email: 'cleo@example.com',
    displayName: null,
    role: 'member',
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
}

async function renderInvite(controller: FakeController) {
    const user = userEvent.setup()
    renderWithController(await InvitePage(), controller)
    return user
}

const email = () => screen.findByLabelText('Google account email')
const send = () => screen.getByRole('button', { name: 'Send Invitation' })

describe('Invite someone', () => {
    it('sends the Invitation, then shows instructions to copy', async () => {
        const invite = vi
            .spyOn(ControllerConnection.prototype, 'inviteMember')
            .mockResolvedValue(CLEO)
        const user = await renderInvite(home())
        const writeText = vi
            .spyOn(navigator.clipboard, 'writeText')
            .mockResolvedValue()
        expect(screen.getByRole('link', { name: 'People' })).toHaveAttribute(
            'href',
            '/settings?section=people'
        )

        await user.type(await email(), ' Cleo@Example.com ')
        await user.click(send())

        const notice = (
            await screen.findByText('Invited cleo@example.com')
        ).closest('[data-slot="notice"]') as HTMLElement
        expect(invite).toHaveBeenCalledExactlyOnceWith('cleo@example.com')
        expect(await email()).toHaveValue('')

        await user.type(await email(), 'dana')
        await user.click(
            within(notice).getByRole('button', { name: 'Copy instructions' })
        )
        expect(writeText).toHaveBeenCalledWith(
            'Sign in with Google at https://dashboard.nemu.test/sign-in\nUse this Google account: cleo@example.com'
        )
        expect(
            await within(notice).findByRole('button', { name: 'Copied' })
        ).toBeInTheDocument()
    })

    it('checks the email on Enter', async () => {
        const invite = vi.spyOn(ControllerConnection.prototype, 'inviteMember')
        const user = await renderInvite(home())
        await user.type(await email(), 'cleo{Enter}')

        expect(screen.getByRole('alert')).toHaveTextContent(
            'Enter the Google account email to invite.'
        )
        expect(invite).not.toHaveBeenCalled()
    })

    it('says why the Invitation wasn’t sent, and keeps the email', async () => {
        vi.spyOn(
            ControllerConnection.prototype,
            'inviteMember'
        ).mockRejectedValue(new Error('They already have a Membership.'))
        const user = await renderInvite(home())
        await user.type(await email(), 'ben@example.com')
        await user.click(send())

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t send the InvitationThey already have a Membership.'
        )
        expect(await email()).toHaveValue('ben@example.com')
        await waitFor(() => expect(send()).toBeEnabled())
    })

    it('shows a Member who can invite, and no form', async () => {
        await renderInvite(home('member'))

        expect(
            await screen.findByText('Invitations are for the Home’s Owners')
        ).toBeInTheDocument()
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('shows no form before the Controller was ever reached', async () => {
        const controller = home()
        controller.goOffline()
        await renderInvite(controller)

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })
})
