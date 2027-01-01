import { FakeController } from '@nemu/controller/testing'
import type { HouseholdMember } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateGate } from '~/components/update-gate'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import SettingsPage from './page'

const site = vi.hoisted(() => ({ channel: 'stable' as 'stable' | 'canary' }))
const nav = vi.hoisted(() => ({ leave: vi.fn<(url: string) => void>() }))
const cloud = vi.hoisted(() => ({
    homes: [] as { controllerId: string; name: string }[],
}))

vi.mock('~/lib/dashboard-channel', () => ({
    get DASHBOARD_CHANNEL() {
        return site.channel
    },
    get OTHER_DASHBOARD_URL() {
        return site.channel === 'stable'
            ? 'https://canary.nemu.test'
            : 'https://app.nemu.test'
    },
}))

vi.mock('~/lib/navigate-away', () => ({
    navigateAway: (url: string) => nav.leave(url),
}))

const keys = vi.hoisted(() => ({
    clear: vi.fn<(controllerId: string) => Promise<void>>(async () => {}),
}))
const router = vi.hoisted(() => ({ replace: vi.fn<(path: string) => void>() }))

vi.mock('~/lib/access-client-keys', async (load) => ({
    ...(await load<typeof import('~/lib/access-client-keys')>()),
    dashboardKeyStore: { clear: keys.clear },
}))

const signedIn = vi.hoisted(() => ({
    user: {
        id: 'user_ada',
        fullName: 'Ada Lovelace',
        primaryEmailAddress: { emailAddress: 'ada@example.com' },
    },
}))

vi.mock('@clerk/nextjs', () => ({
    useUser: () => ({ user: signedIn.user }),
}))

vi.mock('next/navigation', () => ({
    usePathname: () => '/settings',
    useRouter: () => ({
        push: vi.fn(),
        replace: router.replace,
        refresh: vi.fn(),
    }),
}))

vi.mock('@nemu/cloud', () => {
    const reference = (path: string): unknown =>
        new Proxy(() => path, {
            get: (_target, key) => reference(`${path}.${String(key)}`),
        })
    return {
        api: reference('api'),
        useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
        useQuery: () => cloud.homes,
        useMutation: () => vi.fn(async () => null),
    }
})

const ADA: HouseholdMember = {
    id: 'member-ada',
    userId: 'user_ada',
    email: 'ada@example.com',
    displayName: 'Ada Lovelace',
    role: 'owner',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
}
const BEN: HouseholdMember = {
    id: 'member-ben',
    userId: 'user_ben',
    email: 'ben@example.com',
    displayName: 'Ben Okafor',
    role: 'member',
    status: 'active',
    createdAt: '2026-02-01T00:00:00.000Z',
}

const CLEO: HouseholdMember = {
    id: 'member-cleo',
    userId: 'user_cleo',
    email: 'cleo@example.com',
    displayName: 'Cleo Vance',
    role: 'owner',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
}

function home(options?: {
    lanReachable?: boolean
    members?: HouseholdMember[]
}) {
    const members = options?.members ?? [ADA, BEN]
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: options?.lanReachable ?? true,
        role: members.includes(ADA) ? 'owner' : 'member',
    })
    controller.members = members
    controller.accessClients = [
        {
            id: 'access-client-laptop',
            label: 'Ada’s laptop',
            createdAt: '2026-03-01T00:00:00.000Z',
            lastSeenAt: null,
            userId: 'user_ada',
        },
    ]
    controller.releaseStatus = {
        platformVersion: '2026.11.0',
        channel: 'stable',
        newerReleaseAvailable: true,
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
    }
    return controller
}

function renderSettings(controller: FakeController) {
    return renderWithController(
        <UpdateGate>
            <SettingsPage />
        </UpdateGate>,
        controller
    )
}

function card(title: string): HTMLElement {
    const heading = screen.getByText(title)
    const container = heading.closest('[data-slot="card"]')
    if (!(container instanceof HTMLElement)) {
        throw new Error(`No card titled ${title}`)
    }
    return container
}

async function confirm(title: string, action: string): Promise<HTMLElement> {
    const dialog = await screen.findByRole('alertdialog', { name: title })
    const text = dialog.textContent ?? ''
    fireEvent.click(within(dialog).getByRole('button', { name: action }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(text).toContain('Lake House')
    return dialog
}

async function cancel(title: string): Promise<void> {
    const dialog = await screen.findByRole('alertdialog', { name: title })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
}

describe('Settings page', () => {
    beforeEach(() => {
        localStorage.clear()
        cloud.homes = [{ controllerId: 'lake', name: 'Lake House' }]
        site.channel = 'stable'
        nav.leave.mockReset()
        keys.clear.mockClear()
        router.replace.mockClear()
        window.history.replaceState(null, '', '/settings')
    })

    it('shows an Owner the Home’s people, Access Clients and installed Release', async () => {
        renderSettings(home())

        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(
            within(card('Updates')).getByText('An update is waiting.')
        ).toBeInTheDocument()
        expect(
            await screen.findByRole('button', { name: 'Install now' })
        ).toBeInTheDocument()
        expect(screen.getByDisplayValue('Lake House')).toBeInTheDocument()

        const people = card('People')
        expect(within(people).getByText('Ada Lovelace')).toBeInTheDocument()
        expect(within(people).getByText('Ben Okafor')).toBeInTheDocument()
        expect(
            within(people).getByText('ben@example.com · Member')
        ).toBeInTheDocument()
        expect(
            within(people).getAllByRole('button', { name: 'Remove' })
        ).toHaveLength(2)

        const accessClients = card('Access Clients')
        expect(
            within(accessClients).getByText('Ada’s laptop')
        ).toBeInTheDocument()
        expect(
            within(accessClients).getByText(/^Ada Lovelace · Paired /)
        ).toBeInTheDocument()

        expect(
            screen.getByText('Invite someone to this Home')
        ).toBeInTheDocument()
        expect(
            screen.queryByText('Add a device with a code')
        ).not.toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Generate pairing code' })
        ).not.toBeInTheDocument()
    })

    for (const lanReachable of [true, false]) {
        it(`approves and denies a new Access Client over ${lanReachable ? 'LAN' : 'Relay'}`, async () => {
            const controller = home({ lanReachable })
            const request = {
                membershipId: 'mem_ben',
                email: 'ben@example.com',
                createdAt: '2026-11-29T10:00:00.000Z',
                expiresAt: '2999-01-01T00:00:00.000Z',
                state: 'pending' as const,
            }
            controller.requestApproval({
                ...request,
                approvalId: 'apr_phone',
                label: 'Ben’s new phone',
            })
            controller.requestApproval({
                ...request,
                approvalId: 'apr_tablet',
                label: 'Unknown tablet',
            })
            renderSettings(controller)

            const approvals = card('Approval requests')
            expect(
                await within(approvals).findByText('Ben’s new phone')
            ).toBeInTheDocument()
            expect(
                await within(approvals).findAllByText(
                    /^Ben Okafor · requested /
                )
            ).toHaveLength(2)

            const [approvePhone] = within(approvals).getAllByRole('button', {
                name: 'Approve',
            })
            if (!approvePhone) throw new Error('no Approve button')
            fireEvent.click(approvePhone)
            await waitFor(() =>
                expect(
                    within(approvals).queryByText('Ben’s new phone')
                ).not.toBeInTheDocument()
            )
            fireEvent.click(
                within(approvals).getByRole('button', { name: 'Deny' })
            )
            expect(
                await within(approvals).findByText(
                    'No phones or browsers are waiting for approval.'
                )
            ).toBeInTheDocument()
            expect(controller.approvalDecisions).toEqual([
                {
                    approvalId: 'apr_phone',
                    decision: 'approve',
                    via: lanReachable ? 'lan' : 'relay',
                },
                {
                    approvalId: 'apr_tablet',
                    decision: 'deny',
                    via: lanReachable ? 'lan' : 'relay',
                },
            ])
        })
    }

    it('shows a request as soon as the LAN announces it', async () => {
        const controller = home()
        renderSettings(controller)
        const approvals = card('Approval requests')
        expect(
            await within(approvals).findByText(
                'No phones or browsers are waiting for approval.'
            )
        ).toBeInTheDocument()

        act(() =>
            controller.requestApproval({
                approvalId: 'apr_live',
                membershipId: 'mem_ada',
                email: 'ada@example.com',
                label: 'Ada’s new phone',
                createdAt: '2026-11-29T10:00:00.000Z',
                expiresAt: '2999-01-01T00:00:00.000Z',
                state: 'pending',
            })
        )
        expect(
            await within(approvals).findByText('Ada’s new phone')
        ).toBeInTheDocument()
    })

    it('makes a Member an Owner', async () => {
        const controller = home()
        renderSettings(controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Ben Okafor')
        fireEvent.click(
            within(people).getByRole('button', {
                name: 'Make Ben Okafor an Owner',
            })
        )

        await waitFor(() =>
            expect(
                within(people).getByText('ben@example.com · Owner')
            ).toBeInTheDocument()
        )
        expect(controller.members.find((m) => m.id === BEN.id)?.role).toBe(
            'owner'
        )
    })

    it('makes another Owner a Member and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        renderSettings(controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        fireEvent.click(
            within(people).getByRole('button', {
                name: 'Make Cleo Vance a Member',
            })
        )

        await waitFor(() =>
            expect(
                within(people).getByText('cleo@example.com · Member')
            ).toBeInTheDocument()
        )
        expect(controller.backupKey.generation).toBe(2)
        expect(
            within(people).getByText(/still open with the old key/)
        ).toBeInTheDocument()
    })

    it('removes another Owner once confirmed and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        renderSettings(controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByText(/still open with the old key/)
        ).toBeNull()
        const removeCleo = within(people).getAllByRole('button', {
            name: 'Remove',
        })[1]
        if (!removeCleo) throw new Error('No Remove button for Cleo')
        fireEvent.click(removeCleo)
        await cancel('Remove Cleo Vance from Lake House?')
        expect(controller.members).toContainEqual(CLEO)
        fireEvent.click(removeCleo)
        await confirm('Remove Cleo Vance from Lake House?', 'Remove')

        await waitFor(() =>
            expect(within(people).queryByText('Cleo Vance')).toBeNull()
        )
        expect(controller.backupKey.generation).toBe(2)
        expect(
            await within(people).findByText(/still open with the old key/)
        ).toBeInTheDocument()
    })

    it('revokes an Owner’s Access Client and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        renderSettings(controller)

        const accessClients = await waitFor(() => card('Access Clients'))
        await within(accessClients).findByText('Ada’s laptop')
        fireEvent.click(
            within(accessClients).getByRole('button', { name: 'Revoke' })
        )
        await confirm('Revoke Ada’s laptop?', 'Revoke')

        await waitFor(() => expect(controller.backupKey.generation).toBe(2))
        expect(
            await within(card('People')).findByText(
                /still open with the old key/
            )
        ).toBeInTheDocument()
    })

    it('says older backup files still open with the old key when the Backup key changed since this browser last looked', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        const first = renderSettings(controller)
        let people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByText(/still open with the old key/)
        ).toBeNull()
        first.unmount()

        controller.rotateBackupKey()
        renderSettings(controller)

        people = await waitFor(() => card('People'))
        expect(
            await within(people).findByText(/still open with the old key/)
        ).toBeInTheDocument()
    })

    it('never offers to make the last Owner a Member', async () => {
        const controller = home()
        renderSettings(controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Ada Lovelace')
        expect(
            within(people).queryByRole('button', {
                name: 'Make Ada Lovelace a Member',
            })
        ).toBeNull()
    })

    it('hides role changes from a Member', async () => {
        renderSettings(home({ members: [{ ...ADA, role: 'member' }, CLEO] }))

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByRole('button', { name: /^Make / })
        ).toBeNull()
    })

    it('revokes an Access Client by its ID once confirmed', async () => {
        const controller = home()
        renderSettings(controller)

        const accessClients = await waitFor(() => card('Access Clients'))
        await within(accessClients).findByText('Ada’s laptop')
        fireEvent.click(
            within(accessClients).getByRole('button', { name: 'Revoke' })
        )
        await cancel('Revoke Ada’s laptop?')
        expect(controller.revokedAccessClients).toEqual([])
        fireEvent.click(
            within(accessClients).getByRole('button', { name: 'Revoke' })
        )
        await confirm('Revoke Ada’s laptop?', 'Revoke')

        await waitFor(() =>
            expect(controller.revokedAccessClients).toEqual([
                'access-client-laptop',
            ])
        )
        expect(new Set(controller.presentedAccessClientIds)).toEqual(
            new Set([DASHBOARD_ACCESS_CLIENT_ID])
        )
    })

    it('switches the Home this dashboard opened when the Account has several', async () => {
        site.channel = 'canary'
        const lakeId = `nemu_${'a'.repeat(32)}`
        cloud.homes = [
            { controllerId: `nemu_${'b'.repeat(32)}`, name: 'Cabin' },
            { controllerId: lakeId, name: 'Lake House' },
        ]
        localStorage.setItem('nemu.controller.id', lakeId)
        const controller = home()
        if (controller.releaseStatus)
            controller.releaseStatus.channel = 'canary'
        renderSettings(controller)

        expect(
            await screen.findByDisplayValue('Lake House')
        ).toBeInTheDocument()
        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://app.nemu.test/handoff?controller=${lakeId}&path=%2Fsettings`
            )
        )
    })

    it('shows a Member the installed Release but hides Owner-only actions', async () => {
        const adaAsMember: HouseholdMember = { ...ADA, role: 'member' }
        renderSettings(home({ members: [CLEO, adaAsMember] }))

        const people = card('People')
        expect(
            await within(people).findByText('Cleo Vance')
        ).toBeInTheDocument()
        expect(
            within(people).getByText('ada@example.com · Member')
        ).toBeInTheDocument()
        expect(
            within(people).getAllByRole('button', { name: 'Remove' })
        ).toHaveLength(1)
        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(
            screen.queryByText('Invite someone to this Home')
        ).not.toBeInTheDocument()
        expect(
            screen.queryByText('Add a device with a code')
        ).not.toBeInTheDocument()
        expect(
            within(card('Updates')).queryByRole('button')
        ).not.toBeInTheDocument()
    })

    it('shows the Relay connection when the Controller is away from the LAN', async () => {
        renderSettings(home({ lanReachable: false }))

        expect(
            await screen.findByText(
                'Commands pass through the Relay, encrypted end to end.'
            )
        ).toBeInTheDocument()
        expect(
            await within(card('People')).findByText('Ada Lovelace')
        ).toBeInTheDocument()
    })

    it('removes this dashboard only once confirmed', async () => {
        const controller = home()
        renderSettings(controller)
        await within(card('People')).findByText('Ada Lovelace')

        const remove = screen.getByRole('button', {
            name: 'Remove this dashboard',
        })
        fireEvent.click(remove)
        await cancel('Remove this dashboard from Lake House?')
        expect(keys.clear).not.toHaveBeenCalled()

        fireEvent.click(remove)
        const dialog = await confirm(
            'Remove this dashboard from Lake House?',
            'Remove'
        )
        expect(dialog).toHaveTextContent(/Only this browser loses access/)
        await waitFor(() =>
            expect(router.replace).toHaveBeenCalledWith('/setup')
        )
        expect(keys.clear).toHaveBeenCalledWith('lake')
    })

    it('leaves the Home only once confirmed', async () => {
        const controller = home({ members: [ADA, CLEO] })
        renderSettings(controller)
        await within(card('People')).findByText('Ada Lovelace')

        const leave = screen.getByRole('button', { name: 'Leave this Home' })
        fireEvent.click(leave)
        await cancel('Leave Lake House?')
        expect(controller.members).toContainEqual(ADA)
        expect(router.replace).not.toHaveBeenCalled()

        fireEvent.click(leave)
        const dialog = await confirm('Leave Lake House?', 'Leave')
        expect(dialog).toHaveTextContent(/Your Membership in Lake House ends/)
        await waitFor(() =>
            expect(router.replace).toHaveBeenCalledWith('/setup')
        )
        expect(controller.members).not.toContainEqual(ADA)
        expect(keys.clear).toHaveBeenCalledWith('lake')
    })

    it('keeps this browser paired when the Controller refuses Leave', async () => {
        const controller = home()
        renderSettings(controller)
        await within(card('People')).findByText('Ada Lovelace')

        fireEvent.click(screen.getByRole('button', { name: 'Leave this Home' }))
        await confirm('Leave Lake House?', 'Leave')

        const notice = await screen.findByRole('alert')
        expect(notice).toHaveTextContent(/Couldn’t leave Lake House/)
        expect(notice).toHaveTextContent(/needs at least one Owner/)
        expect(controller.members).toContainEqual(ADA)
        expect(keys.clear).not.toHaveBeenCalled()
        expect(router.replace).not.toHaveBeenCalled()
    })

    it('offers Leave only while the Controller can be reached', async () => {
        const controller = home({ lanReachable: false })
        controller.relayReachable = false
        renderSettings(controller)

        expect(
            await screen.findByText('The Controller can’t be reached.')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Leave this Home' })
        ).toBeDisabled()

        fireEvent.click(
            screen.getByRole('button', { name: 'Remove this dashboard' })
        )
        expect(
            await screen.findByRole('alertdialog', {
                name: 'Remove this dashboard from Lake House?',
            })
        ).toHaveTextContent(/still trusts this browser/)
    })

    it('says why a person couldn’t be removed', async () => {
        renderSettings(home())
        const people = card('People')
        await within(people).findByText('Ada Lovelace')
        const [removeMe] = within(people).getAllByRole('button', {
            name: 'Remove',
        })
        if (!removeMe) throw new Error('No Remove button for Ada')
        fireEvent.click(removeMe)
        await confirm('Remove yourself from Lake House?', 'Remove')

        const notice = await screen.findByRole('alert')
        expect(notice).toHaveTextContent(/Couldn’t remove this person/)
        expect(notice).toHaveTextContent(/needs at least one Owner/)
    })
})
