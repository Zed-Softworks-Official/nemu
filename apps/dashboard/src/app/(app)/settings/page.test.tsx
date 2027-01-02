import { FakeController, FakeTransport } from '@nemu/controller/testing'
import { ApiError, type HouseholdMember } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type Link from 'next/link'
import { type ComponentProps, useSyncExternalStore } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateGate } from '~/components/update-gate'
import { FallbackBanner } from '~/components/updates/fallback-notice'
import { setupNotice } from '~/lib/setup-notice'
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

const address = vi.hoisted(() => {
    const readers = new Set<() => void>()
    const push = window.history.pushState.bind(window.history)
    window.history.pushState = (...entry) => {
        push(...entry)
        for (const read of readers) read()
    }
    window.addEventListener('popstate', () => {
        for (const read of readers) read()
    })
    return {
        query: () => window.location.search,
        subscribe: (read: () => void) => {
            readers.add(read)
            return () => readers.delete(read)
        },
    }
})

vi.mock('next/link', () => ({
    default: ({
        onNavigate,
        prefetch: _prefetch,
        ...props
    }: ComponentProps<typeof Link>) => (
        <a
            {...props}
            href={String(props.href)}
            onClick={(event) => {
                event.preventDefault()
                let handled = false
                onNavigate?.({
                    preventDefault: () => {
                        handled = true
                    },
                })
                if (!handled) {
                    window.history.pushState(null, '', String(props.href))
                }
            }}
        />
    ),
}))

vi.mock('next/navigation', () => ({
    usePathname: () => '/settings',
    useSearchParams: () =>
        new URLSearchParams(
            useSyncExternalStore(address.subscribe, address.query)
        ),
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

const section = (title: string): HTMLElement =>
    screen.getByRole('region', { name: title })

const category = (name: string | RegExp): HTMLElement =>
    within(screen.getByRole('navigation', { name: 'Settings' })).getByRole(
        'link',
        { name }
    )

function open(name: 'General' | 'Updates' | 'Network') {
    fireEvent.click(category(name))
}

function openPeople(): HTMLElement {
    fireEvent.click(category('People'))
    return section('People')
}

function openAccessClients(): HTMLElement {
    fireEvent.click(category(/^Access Clients/))
    return section('Access Clients')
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

        expect(
            await within(section('Controller')).findByText('Lake House')
        ).toBeVisible()

        open('Updates')
        expect(await screen.findByText('2026.11.0')).toBeVisible()
        expect(
            within(section('Updates')).getByText('An update is waiting')
        ).toBeInTheDocument()
        expect(
            await screen.findByRole('button', { name: 'Install now' })
        ).toBeInTheDocument()

        const people = openPeople()
        expect(within(people).getByText('Ada Lovelace')).toBeInTheDocument()
        expect(within(people).getByText('Ben Okafor')).toBeInTheDocument()
        expect(
            within(people).getByText('ben@example.com · Member')
        ).toBeInTheDocument()
        expect(
            within(people).getAllByRole('button', { name: 'Remove' })
        ).toHaveLength(1)
        expect(
            within(people).getAllByRole('button', { name: 'Leave' })
        ).toHaveLength(1)
        expect(section('Invite someone to this Home')).toBeVisible()

        const accessClients = openAccessClients()
        expect(
            within(accessClients).getByText('Ada’s laptop')
        ).toBeInTheDocument()
        expect(
            within(accessClients).getByText(/^Ada Lovelace · Paired /)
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

            openAccessClients()
            const approvals = section('Approval requests')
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

    it('says which answer is being sent, and nothing about waiting phones before the first read', async () => {
        const controller = home()
        controller.requestApproval({
            approvalId: 'apr_phone',
            membershipId: 'mem_ben',
            email: 'ben@example.com',
            label: 'Ben’s new phone',
            createdAt: '2026-11-29T10:00:00.000Z',
            expiresAt: '2999-01-01T00:00:00.000Z',
            state: 'pending',
        })
        let list = () => {}
        const listed = new Promise<void>((resolve) => {
            list = resolve
        })
        let answer = () => {}
        const answered = new Promise<void>((resolve) => {
            answer = resolve
        })
        const read = FakeTransport.prototype.listAccessClientApprovals
        const decide = FakeTransport.prototype.decideAccessClientApproval
        vi.spyOn(
            FakeTransport.prototype,
            'listAccessClientApprovals'
        ).mockImplementation(async function (this: FakeTransport) {
            await listed
            return read.call(this)
        })
        vi.spyOn(
            FakeTransport.prototype,
            'decideAccessClientApproval'
        ).mockImplementation(async function (this: FakeTransport, ...request) {
            await answered
            return decide.apply(this, request)
        })
        renderSettings(controller)
        await screen.findByText('Ben Okafor')
        openAccessClients()
        const approvals = section('Approval requests')
        expect(
            within(approvals).queryByText(/^No phones or browsers are waiting/)
        ).toBeNull()

        list()
        fireEvent.click(
            await within(approvals).findByRole('button', { name: 'Approve' })
        )
        expect(
            await within(approvals).findByRole('button', { name: 'Approving…' })
        ).toBeDisabled()
        expect(
            within(approvals).getByRole('button', { name: 'Deny' })
        ).toBeDisabled()

        answer()
        expect(
            await within(approvals).findByText(
                'No phones or browsers are waiting for approval.'
            )
        ).toBeInTheDocument()
        vi.restoreAllMocks()
    })

    it('shows a request as soon as the LAN announces it', async () => {
        const controller = home()
        renderSettings(controller)
        openAccessClients()
        const approvals = section('Approval requests')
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

        const people = openPeople()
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

        const people = openPeople()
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
        expect(screen.getByText(/still open with the old key/)).toBeVisible()
    })

    it('removes another Owner once confirmed and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        renderSettings(controller)

        const people = openPeople()
        await within(people).findByText('Cleo Vance')
        expect(screen.queryByText(/still open with the old key/)).toBeNull()
        const removeCleo = within(people).getAllByRole('button', {
            name: 'Remove',
        })[0]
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
            await screen.findByText(/still open with the old key/)
        ).toBeVisible()
    })

    it('revokes an Owner’s Access Client and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        renderSettings(controller)

        const accessClients = openAccessClients()
        await within(accessClients).findByText('Ada’s laptop')
        fireEvent.click(
            within(accessClients).getByRole('button', { name: 'Revoke' })
        )
        await confirm('Revoke Ada’s laptop?', 'Revoke')

        await waitFor(() => expect(controller.backupKey.generation).toBe(2))
        expect(
            await screen.findByText(/still open with the old key/)
        ).toBeVisible()
        openPeople()
        expect(screen.getByText(/still open with the old key/)).toBeVisible()
        open('General')
        expect(screen.queryByText(/still open with the old key/)).toBeNull()
    })

    it('says older backup files still open with the old key when the Backup key changed since this browser last looked', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        const first = renderSettings(controller)
        const people = openPeople()
        await within(people).findByText('Cleo Vance')
        expect(screen.queryByText(/still open with the old key/)).toBeNull()
        first.unmount()

        controller.rotateBackupKey()
        renderSettings(controller)

        openPeople()
        expect(
            await screen.findByText(/still open with the old key/)
        ).toBeVisible()
    })

    it('never offers to make the last Owner a Member', async () => {
        const controller = home()
        renderSettings(controller)

        const people = openPeople()
        await within(people).findByText('Ada Lovelace')
        expect(
            within(people).queryByRole('button', {
                name: 'Make Ada Lovelace a Member',
            })
        ).toBeNull()
    })

    it('hides role changes from a Member', async () => {
        renderSettings(home({ members: [{ ...ADA, role: 'member' }, CLEO] }))

        const people = openPeople()
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByRole('button', { name: /^Make / })
        ).toBeNull()
    })

    it('revokes an Access Client by its ID once confirmed', async () => {
        const controller = home()
        renderSettings(controller)

        const accessClients = openAccessClients()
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
            await within(section('Controller')).findByText('Lake House')
        ).toBeVisible()
        open('Updates')
        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://app.nemu.test/handoff?controller=${lakeId}&path=%2Fsettings%3Fsection%3Dupdates`
            )
        )
    })

    it('shows a Member the installed Release but hides Owner-only actions', async () => {
        const adaAsMember: HouseholdMember = { ...ADA, role: 'member' }
        renderSettings(home({ members: [CLEO, adaAsMember] }))

        const people = openPeople()
        expect(
            await within(people).findByText('Cleo Vance')
        ).toBeInTheDocument()
        expect(
            within(people).getByText('ada@example.com · Member')
        ).toBeInTheDocument()
        expect(
            within(people).queryByRole('button', { name: 'Remove' })
        ).toBeNull()
        expect(
            within(people).getAllByRole('button', { name: 'Leave' })
        ).toHaveLength(1)
        expect(
            screen.queryByText('Invite someone to this Home')
        ).not.toBeInTheDocument()
        expect(
            screen.queryByText('Add a device with a code')
        ).not.toBeInTheDocument()
        open('Updates')
        expect(await screen.findByText('2026.11.0')).toBeVisible()
        expect(
            within(section('Updates')).queryByRole('button')
        ).not.toBeInTheDocument()
    })

    it('shows the Relay connection when the Controller is away from the LAN', async () => {
        renderSettings(home({ lanReachable: false }))

        open('Network')
        expect(
            await screen.findByText(
                'Connected through the Relay, encrypted end to end.'
            )
        ).toBeVisible()
        expect(
            await within(openPeople()).findByText('Ada Lovelace')
        ).toBeInTheDocument()
    })

    const removeButton = () =>
        screen.getByRole('button', { name: 'Remove this browser' })
    const leaveButton = () =>
        within(section('This browser')).getByRole('button', {
            name: 'Leave Lake House',
        })

    it('removes this browser only once confirmed', async () => {
        const controller = home()
        renderSettings(controller)
        await within(openPeople()).findByText('Ada Lovelace')
        openAccessClients()

        fireEvent.click(removeButton())
        await cancel('Remove this browser from Lake House?')
        expect(keys.clear).not.toHaveBeenCalled()

        fireEvent.click(removeButton())
        const dialog = await confirm(
            'Remove this browser from Lake House?',
            'Remove'
        )
        expect(dialog).toHaveTextContent(/Only this browser loses access/)
        await waitFor(() =>
            expect(router.replace).toHaveBeenCalledWith('/setup')
        )
        expect(controller.revokedVia).toEqual(['lan'])
        expect(keys.clear).toHaveBeenCalledWith('lake')
    })

    it('keeps this browser paired and says why when the Controller refuses to remove it', async () => {
        const controller = home()
        controller.revokeCurrent = () => {
            throw new ApiError(
                'busy',
                'The Controller is restoring a Home',
                409
            )
        }
        renderSettings(controller)
        await within(openPeople()).findByText('Ada Lovelace')
        openAccessClients()

        fireEvent.click(removeButton())
        await confirm('Remove this browser from Lake House?', 'Remove')

        const notice = await within(section('This browser')).findByRole('alert')
        expect(notice).toHaveTextContent(/Couldn’t remove this browser/)
        expect(notice).toHaveTextContent(/The Controller is restoring a Home/)
        expect(keys.clear).not.toHaveBeenCalled()
        expect(router.replace).not.toHaveBeenCalled()
        expect(removeButton()).toBeEnabled()
    })

    it('clears this browser when the Controller had already removed it', async () => {
        const controller = home()
        controller.revokeCurrent = () => {
            throw new ApiError('not_found', 'No such Access Client', 404)
        }
        renderSettings(controller)
        await within(openPeople()).findByText('Ada Lovelace')
        openAccessClients()

        fireEvent.click(removeButton())
        await confirm('Remove this browser from Lake House?', 'Remove')

        await waitFor(() => expect(keys.clear).toHaveBeenCalledWith('lake'))
        expect(router.replace).toHaveBeenCalledWith('/setup')
        expect(setupNotice.take()).toBe(
            'This browser was already removed from Lake House.'
        )
    })

    it('leaves the Home only once confirmed', async () => {
        const controller = home({ members: [ADA, CLEO] })
        renderSettings(controller)
        await within(openPeople()).findByText('Ada Lovelace')
        openAccessClients()

        fireEvent.click(leaveButton())
        await cancel('Leave Lake House?')
        expect(controller.leftVia).toEqual([])
        expect(router.replace).not.toHaveBeenCalled()

        fireEvent.click(leaveButton())
        const dialog = await confirm('Leave Lake House?', 'Leave')
        expect(dialog).toHaveTextContent(/Your Membership in Lake House ends/)
        await waitFor(() =>
            expect(router.replace).toHaveBeenCalledWith('/setup')
        )
        expect(controller.leftVia).toEqual(['lan'])
        expect(keys.clear).toHaveBeenCalledWith('lake')
    })

    it('leaves the Home when a person removes themselves from People', async () => {
        const controller = home({ members: [ADA, CLEO] })
        renderSettings(controller)
        const people = openPeople()
        await within(people).findByText('Ada Lovelace')

        fireEvent.click(within(people).getByRole('button', { name: 'Leave' }))
        await confirm('Leave Lake House?', 'Leave')

        await waitFor(() =>
            expect(router.replace).toHaveBeenCalledWith('/setup')
        )
        expect(controller.leftVia).toEqual(['lan'])
        expect(keys.clear).toHaveBeenCalledWith('lake')
    })

    for (const from of ['This browser', 'People']) {
        it(`keeps this browser paired when the Controller refuses Leave from ${from}`, async () => {
            const controller = home()
            controller.lastOwner = true
            renderSettings(controller)
            await within(openPeople()).findByText('Ada Lovelace')
            if (from === 'This browser') openAccessClients()

            fireEvent.click(
                within(section(from)).getByRole('button', { name: /^Leave/ })
            )
            await confirm('Leave Lake House?', 'Leave')

            const notice = await within(section(from)).findByRole('alert')
            expect(notice).toHaveTextContent(/Couldn’t leave Lake House/)
            expect(notice).toHaveTextContent(
                /You are the only Owner of Lake House/
            )
            expect(controller.leftVia).toEqual([])
            expect(keys.clear).not.toHaveBeenCalled()
            expect(router.replace).not.toHaveBeenCalled()
        })
    }

    it('only clears this browser while the Controller can’t be reached, and offers no Leave', async () => {
        const controller = home({ lanReachable: false })
        controller.relayReachable = false
        renderSettings(controller)

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        openAccessClients()
        expect(leaveButton()).toBeDisabled()

        fireEvent.click(removeButton())
        const dialog = await confirm(
            'Remove this browser from Lake House?',
            'Remove'
        )
        expect(dialog).toHaveTextContent(
            /this only clears Lake House from this browser/
        )
        await waitFor(() => expect(keys.clear).toHaveBeenCalledWith('lake'))
        expect(controller.revokedVia).toEqual([])
        expect(router.replace).toHaveBeenCalledWith('/setup')
    })

    it('says why a person couldn’t be removed', async () => {
        const controller = home()
        renderSettings(controller)
        const people = openPeople()
        await within(people).findByText('Ben Okafor')
        controller.members = [ADA]
        fireEvent.click(within(people).getByRole('button', { name: 'Remove' }))
        await confirm('Remove Ben Okafor from Lake House?', 'Remove')

        const notice = await within(people).findByRole('alert')
        expect(notice).toHaveTextContent(/Couldn’t remove this person/)
        expect(notice).toHaveTextContent(/No such member/)
    })

    it('keeps the last known people with their controls off after the connection drops', async () => {
        const controller = home()
        renderSettings(controller)
        const people = openPeople()
        await within(people).findByText('Ben Okafor')

        open('Network')
        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        openPeople()
        expect(within(people).getByText('Ben Okafor')).toBeVisible()
        expect(within(people).getByText('Last known')).toBeInTheDocument()
        expect(
            within(people).getByRole('button', { name: 'Remove' })
        ).toBeDisabled()
        expect(
            within(openAccessClients()).getByText('Ada’s laptop')
        ).toBeVisible()
    })

    it('keeps the Controller Wi-Fi countdown when the Controller drops away', async () => {
        const controller = home()
        controller.useNemuOsNetwork()
        controller.startWifiChange({ ssid: 'Hearth' })
        renderSettings(controller)
        expect(await screen.findByText('Joining Hearth…')).toBeInTheDocument()

        open('Network')
        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        open('General')
        open('Network')
        expect(
            within(section('Controller network')).getByText('Joining Hearth…')
        ).toBeInTheDocument()
        expect(
            within(section('Controller network')).getAllByText(
                /It goes back by itself in \d+ s\./
            )
        ).not.toHaveLength(0)
    })

    it('offers to read the people again when the first read fails', async () => {
        const controller = home()
        const members = controller.members
        Object.defineProperty(controller, 'members', {
            configurable: true,
            get: () => {
                throw new Error('The Controller is busy')
            },
        })
        renderSettings(controller)
        openPeople()

        const notice = await screen.findByText(
            'Couldn’t load the people and Access Clients'
        )
        expect(screen.queryByText('No people yet.')).toBeNull()

        Object.defineProperty(controller, 'members', { value: members })
        const alert = notice.closest('[role="alert"]')
        if (!(alert instanceof HTMLElement)) throw new Error('No alert')
        fireEvent.click(
            within(alert).getByRole('button', { name: 'Try again' })
        )

        expect(
            await within(openPeople()).findByText('Ada Lovelace')
        ).toBeInTheDocument()
    })
})

describe('Settings categories', () => {
    beforeEach(() => {
        localStorage.clear()
        cloud.homes = [{ controllerId: 'lake', name: 'Lake House' }]
    })

    const current = () =>
        within(screen.getByRole('navigation', { name: 'Settings' }))
            .getAllByRole('link')
            .filter((link) => link.getAttribute('aria-current') === 'page')
            .map((link) => link.textContent)

    for (const address of ['/settings', '/settings?section=nonsense']) {
        it(`opens General at ${address}`, () => {
            window.history.replaceState(null, '', address)
            renderSettings(home())

            expect(current()).toEqual(['General'])
            expect(section('Controller')).toBeVisible()
            expect(screen.queryByRole('region', { name: 'People' })).toBeNull()
        })
    }

    it('opens the category the address names', () => {
        window.history.replaceState(null, '', '/settings?section=people')
        renderSettings(home())

        expect(current()).toEqual(['People'])
        expect(section('People')).toBeVisible()
        expect(screen.queryByRole('region', { name: 'Controller' })).toBeNull()
    })

    it('shows the chosen category alone and keeps it in the address', () => {
        window.history.replaceState(null, '', '/settings')
        renderSettings(home())
        const shown: [string | RegExp, string, string][] = [
            ['Updates', 'updates', 'Updates'],
            ['Network', 'network', 'Connection'],
            ['People', 'people', 'People'],
            [/^Access Clients/, 'access-clients', 'This browser'],
            ['General', 'general', 'Controller'],
        ]

        for (const [name, id, title] of shown) {
            fireEvent.click(category(name))

            expect(current()).toEqual([category(name).textContent])
            expect(window.location.pathname).toBe('/settings')
            expect(window.location.search).toBe(`?section=${id}`)
            for (const [, , other] of shown) {
                const regions = screen.queryAllByRole('region', { name: other })
                expect(regions).toHaveLength(other === title ? 1 : 0)
            }
        }
    })

    it('says from every category how many requests wait', async () => {
        window.history.replaceState(null, '', '/settings')
        const controller = home()
        for (const approvalId of ['apr_phone', 'apr_tablet']) {
            controller.requestApproval({
                approvalId,
                membershipId: 'mem_ben',
                email: 'ben@example.com',
                label: approvalId,
                createdAt: '2026-11-29T10:00:00.000Z',
                expiresAt: '2999-01-01T00:00:00.000Z',
                state: 'pending',
            })
        }
        renderSettings(controller)

        expect(current()).toEqual(['General'])
        expect(await screen.findByText('2 waiting')).toBeVisible()
        expect(category(/^Access Clients/)).toHaveTextContent('2 waiting')
        open('Network')
        expect(screen.getByText('2 waiting')).toBeVisible()

        openAccessClients()
        for (const left of ['1 waiting', null]) {
            const [deny] = screen.getAllByRole('button', { name: 'Deny' })
            if (!deny) throw new Error('No Deny button')
            fireEvent.click(deny)
            await waitFor(() =>
                expect(screen.queryByText(/^\d+ waiting$/)?.textContent).toBe(
                    left ?? undefined
                )
            )
        }
    })

    for (const { overlay, category: from, title, role, trigger } of [
        {
            overlay: 'the Revoke confirmation',
            category: 'Access Clients',
            title: 'Access Clients',
            role: 'alertdialog',
            trigger: 'Revoke',
        },
        {
            overlay: 'the Install now confirmation',
            category: 'Updates',
            title: 'Updates',
            role: 'alertdialog',
            trigger: 'Install now',
        },
        {
            overlay: 'an open list of times',
            category: 'Updates',
            title: 'Updates',
            role: 'listbox',
            trigger: 'Start',
        },
    ] as const) {
        it(`closes ${overlay} when Back shows another category`, async () => {
            const user = userEvent.setup()
            const controller = home()
            if (controller.releaseStatus) {
                controller.releaseStatus.os = {
                    osVersion: '0.3.0',
                    board: 'pi5',
                    osRelease: { result: 'noneToInstall' },
                    updateWindow: {
                        start: '03:00',
                        end: '05:00',
                        timezone: 'UTC',
                    },
                }
            }
            renderSettings(controller)
            openPeople()
            fireEvent.click(category(from))
            const control = await within(section(title)).findByRole(
                role === 'listbox' ? 'combobox' : 'button',
                { name: trigger }
            )
            await user.click(control)
            expect(await screen.findByRole(role)).toBeVisible()

            act(() => window.history.back())

            await waitFor(() => expect(screen.queryByRole(role)).toBeNull())
            expect(section('People')).toBeVisible()
            expect(controller.revokedAccessClients).toEqual([])

            fireEvent.click(category(from))
            expect(section(title)).toBeVisible()
            expect(screen.queryByRole(role)).toBeNull()
        })
    }

    it('keeps a half-typed invitation while another category shows, and checks it on Enter', async () => {
        window.history.replaceState(null, '', '/settings?section=people')
        const user = userEvent.setup()
        const controller = home()
        renderSettings(controller)
        const email = () => screen.getByLabelText('Google account email')
        await user.type(
            await screen.findByLabelText('Google account email'),
            'cleo'
        )

        open('General')
        expect(email()).not.toBeVisible()
        openPeople()
        expect(email()).toBeVisible()
        expect(email()).toHaveValue('cleo')

        await user.type(email(), '{Enter}')
        expect(screen.getByRole('alert')).toHaveTextContent(
            'Enter the Google account email to invite.'
        )
        expect(controller.members).toHaveLength(2)
    })

    it('shows a failed OS update above every category except Updates, which shows it itself', async () => {
        window.history.replaceState(null, '', '/settings')
        const controller = home()
        if (!controller.releaseStatus) throw new Error('No Release status')
        controller.releaseStatus.os = {
            osVersion: '0.3.0',
            board: 'pi5',
            osRelease: { result: 'noneToInstall' },
            updateWindow: { start: '03:00', end: '05:00', timezone: 'UTC' },
            lastUpdateResult: {
                outcome: 'fellBack',
                startedAt: '2026-01-01T03:00:00Z',
                finishedAt: '2026-01-01T03:10:00Z',
            },
        }
        renderWithController(
            <UpdateGate>
                <div data-testid="banner">
                    <FallbackBanner />
                </div>
                <SettingsPage />
            </UpdateGate>,
            controller
        )
        const banner = screen.getByTestId('banner')
        const notices = () =>
            screen.getAllByRole('status', { name: 'Last OS update' })

        await waitFor(() => expect(banner).not.toBeEmptyDOMElement())
        for (const name of ['General', 'Network'] as const) {
            open(name)
            expect(notices()).toHaveLength(1)
            expect(banner).toContainElement(notices()[0] ?? null)
        }

        open('Updates')
        expect(banner).toBeEmptyDOMElement()
        expect(notices()).toHaveLength(1)
        expect(section('Updates')).toContainElement(notices()[0] ?? null)
    })

    it('shows why the people couldn’t load in People and Access Clients only', async () => {
        window.history.replaceState(null, '', '/settings?section=people')
        const controller = home()
        Object.defineProperty(controller, 'members', {
            get: () => {
                throw new Error('The Controller is busy')
            },
        })
        renderSettings(controller)
        const title = 'Couldn’t load the people and Access Clients'

        expect(await screen.findByText(title)).toBeVisible()
        openAccessClients()
        expect(screen.getByText(title)).toBeVisible()
        for (const name of ['General', 'Updates', 'Network'] as const) {
            open(name)
            expect(screen.queryByText(title)).toBeNull()
        }
    })
})
