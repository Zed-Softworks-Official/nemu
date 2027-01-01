import { formatRequestedAt } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { AccessClientApproval } from '@nemu/protocol'
import {
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'

import { AccessClientApprovals } from '~/components/access-client-approvals'
import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
import { pairedServices } from '~/test/home-session-services'

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }

const REQUEST: AccessClientApproval = {
    approvalId: 'apr_phone',
    membershipId: 'mem_ben',
    email: 'ben@example.com',
    label: 'Ben’s new phone',
    createdAt: '2026-11-29T10:00:00.000Z',
    expiresAt: '2999-01-01T00:00:00.000Z',
    state: 'pending',
}

describe.each([
    ['LAN', 'lan', true],
    ['Relay', 'relay', false],
] as const)('Approval requests over %s', (_label, mode, lanReachable) => {
    async function renderApprovals(controller: FakeController) {
        const { services } = await pairedServices(controller)
        await render(
            <HomeSessionProvider homes={[LAKE]} services={services}>
                <AccessClientApprovals />
            </HomeSessionProvider>
        )
    }

    function lake(): FakeController {
        return new FakeController({
            controllerId: 'lake',
            name: 'Lake House',
            lanReachable,
            acceptedAccessClients: ['phone'],
            role: 'owner',
        })
    }

    it('shows each request with its device label and when it was made, and approves it with one tap', async () => {
        const controller = lake()
        controller.requestApproval(REQUEST)
        controller.requestApproval({
            ...REQUEST,
            approvalId: 'apr_tablet',
            label: 'Unknown tablet',
        })
        await renderApprovals(controller)

        expect(
            await screen.findByText('Ben’s new phone', {}, { timeout: 5000 })
        ).toBeTruthy()
        expect(screen.getByText('Unknown tablet')).toBeTruthy()
        expect(
            screen.getAllByText(
                `ben@example.com · requested ${formatRequestedAt(REQUEST.createdAt)}`
            )
        ).toHaveLength(2)

        await fireEvent.press(
            screen.getByRole('button', { name: 'Approve Ben’s new phone' })
        )
        await waitFor(() =>
            expect(screen.queryByText('Ben’s new phone')).toBeNull()
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Deny Unknown tablet' })
        )
        expect(
            await screen.findByText(
                'No phones or browsers are waiting for approval.'
            )
        ).toBeTruthy()
        expect(controller.approvalDecisions).toEqual([
            { approvalId: 'apr_phone', decision: 'approve', via: mode },
            { approvalId: 'apr_tablet', decision: 'deny', via: mode },
        ])
    })

    it.each([
        ['Approve', 'Approving…', 'Deny'],
        ['Deny', 'Denying…', 'Approve'],
    ])('shows that %s is the one running', async (name, running, other) => {
        const controller = lake()
        controller.requestApproval(REQUEST)
        await renderApprovals(controller)
        await screen.findByText('Ben’s new phone', {}, { timeout: 5000 })
        const decide = controller.decideApproval.bind(controller)
        let answerNow: () => void = () => {}
        const waiting = new Promise<void>((resolve) => {
            answerNow = resolve
        })
        jest.spyOn(controller, 'decideApproval').mockImplementation(
            (...asked) => waiting.then(() => decide(...asked)) as never
        )

        await fireEvent.press(
            screen.getByRole('button', { name: `${name} Ben’s new phone` })
        )
        await screen.findByText(running)
        expect(screen.getByText(other)).toBeTruthy()
        expect(screen.queryByText(name)).toBeNull()
        for (const answer of [name, other]) {
            expect(
                screen.getByRole('button', {
                    name: `${answer} Ben’s new phone`,
                }).props.accessibilityState
            ).toMatchObject({ busy: answer === name, disabled: true })
        }
        answerNow()
        await waitFor(() =>
            expect(screen.queryByText('Ben’s new phone')).toBeNull()
        )
    })

    it('says the requests could not be read, not that there are none', async () => {
        const controller = lake()
        const read = jest
            .spyOn(controller, 'pendingApprovals')
            .mockImplementation(() => {
                throw new Error('The Controller did not answer')
            })
        await renderApprovals(controller)

        await screen.findByText(
            'Couldn’t load the approval requests',
            {},
            { timeout: 5000 }
        )
        expect(
            screen.queryByText(
                'No phones or browsers are waiting for approval.'
            )
        ).toBeNull()

        read.mockRestore()
        await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
        await screen.findByText(
            'No phones or browsers are waiting for approval.'
        )
    })
})
