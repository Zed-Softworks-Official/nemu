import { FakeController } from '@nemu/controller/testing'
import type { HouseholdMember } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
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
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: options?.lanReachable ?? true,
    })
    controller.members = options?.members ?? [ADA, BEN]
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

function card(title: string): HTMLElement {
    const heading = screen.getByText(title)
    const container = heading.closest('[data-slot="card"]')
    if (!(container instanceof HTMLElement)) {
        throw new Error(`No card titled ${title}`)
    }
    return container
}

describe('Settings page', () => {
    beforeEach(() => {
        localStorage.clear()
        cloud.homes = [{ controllerId: 'lake', name: 'Lake House' }]
        site.channel = 'stable'
        nav.leave.mockReset()
        window.history.replaceState(null, '', '/settings')
    })

    it('shows an Owner the Home’s people, Access Clients and installed Release', async () => {
        renderWithController(<SettingsPage />, home())

        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(
            screen.getByText('Stable', { selector: 'p' })
        ).toBeInTheDocument()
        expect(
            screen.getByText('A newer Release is available.')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Install' })
        ).toBeInTheDocument()
        expect(screen.getByDisplayValue('Lake House')).toBeInTheDocument()

        const people = card('People')
        expect(within(people).getByText('Ada Lovelace')).toBeInTheDocument()
        expect(within(people).getByText('Ben Okafor')).toBeInTheDocument()
        expect(
            within(people).getByText('ben@example.com · member')
        ).toBeInTheDocument()
        expect(
            within(people).getAllByRole('button', { name: 'Remove' })
        ).toHaveLength(2)

        const devices = card('Devices')
        expect(within(devices).getByText('Ada’s laptop')).toBeInTheDocument()
        expect(
            within(devices).getByText(/^Ada Lovelace · Paired /)
        ).toBeInTheDocument()

        expect(
            screen.getByText('Invite someone to this home')
        ).toBeInTheDocument()
        // Pairing needs no code any more (ADR-0039).
        expect(
            screen.queryByText('Add a device with a code')
        ).not.toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Generate pairing code' })
        ).not.toBeInTheDocument()
    })

    for (const lanReachable of [true, false]) {
        it(`approves and denies a new device over ${lanReachable ? 'LAN' : 'Relay'}`, async () => {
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
            renderWithController(<SettingsPage />, controller)

            const approvals = card('Approval requests')
            expect(
                await within(approvals).findByText('Ben’s new phone')
            ).toBeInTheDocument()
            expect(
                within(approvals).getAllByText(/^Ben Okafor · requested /)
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
                    'No devices are waiting for approval.'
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
        renderWithController(<SettingsPage />, controller)
        const approvals = card('Approval requests')
        expect(
            await within(approvals).findByText(
                'No devices are waiting for approval.'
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
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Ben Okafor')
        fireEvent.click(
            within(people).getByRole('button', {
                name: 'Make Ben Okafor an Owner',
            })
        )

        await waitFor(() =>
            expect(
                within(people).getByText('ben@example.com · owner')
            ).toBeInTheDocument()
        )
        expect(controller.members.find((m) => m.id === BEN.id)?.role).toBe(
            'owner'
        )
    })

    it('makes another Owner a Member and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        fireEvent.click(
            within(people).getByRole('button', {
                name: 'Make Cleo Vance a Member',
            })
        )

        await waitFor(() =>
            expect(
                within(people).getByText('cleo@example.com · member')
            ).toBeInTheDocument()
        )
        expect(controller.backupKey.generation).toBe(2)
        expect(
            within(people).getByText(/still open with the old key/)
        ).toBeInTheDocument()
    })

    it('removes another Owner and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByText(/still open with the old key/)
        ).toBeNull()
        // Rows follow the Members' order: Ada, Cleo, Ben.
        const removeCleo = within(people).getAllByRole('button', {
            name: 'Remove',
        })[1]
        if (!removeCleo) throw new Error('No Remove button for Cleo')
        fireEvent.click(removeCleo)

        await waitFor(() =>
            expect(within(people).queryByText('Cleo Vance')).toBeNull()
        )
        expect(controller.backupKey.generation).toBe(2)
        expect(
            await within(people).findByText(/still open with the old key/)
        ).toBeInTheDocument()
    })

    it('revokes an Owner’s device and says older backup files still open with the old key', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const devices = await waitFor(() => card('Devices'))
        await within(devices).findByText('Ada’s laptop')
        fireEvent.click(within(devices).getByRole('button', { name: 'Revoke' }))

        await waitFor(() => expect(controller.backupKey.generation).toBe(2))
        expect(
            await within(card('People')).findByText(
                /still open with the old key/
            )
        ).toBeInTheDocument()
    })

    it('says older backup files still open with the old key when the Backup key changed since this browser last looked', async () => {
        const controller = home({ members: [ADA, CLEO, BEN] })
        controller.role = 'owner'
        const first = renderWithController(<SettingsPage />, controller)
        let people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByText(/still open with the old key/)
        ).toBeNull()
        first.unmount()

        // Another Owner's device demoted Cleo meanwhile.
        controller.rotateBackupKey()
        renderWithController(<SettingsPage />, controller)

        people = await waitFor(() => card('People'))
        expect(
            await within(people).findByText(/still open with the old key/)
        ).toBeInTheDocument()
    })

    it('never offers to make the last Owner a Member', async () => {
        const controller = home()
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Ada Lovelace')
        expect(
            within(people).queryByRole('button', {
                name: 'Make Ada Lovelace a Member',
            })
        ).toBeNull()
    })

    it('hides role changes from a Member', async () => {
        renderWithController(
            <SettingsPage />,
            home({ members: [{ ...ADA, role: 'member' }, CLEO] })
        )

        const people = await waitFor(() => card('People'))
        await within(people).findByText('Cleo Vance')
        expect(
            within(people).queryByRole('button', { name: /^Make / })
        ).toBeNull()
    })

    it('revokes a device by its Access Client ID', async () => {
        const controller = home()
        renderWithController(<SettingsPage />, controller)

        const devices = await waitFor(() => card('Devices'))
        await within(devices).findByText('Ada’s laptop')
        fireEvent.click(within(devices).getByRole('button', { name: 'Revoke' }))

        await waitFor(() =>
            expect(controller.revokedAccessClients).toEqual([
                'access-client-laptop',
            ])
        )
        // Every request carried this browser's keys, never a token.
        expect(new Set(controller.presentedAccessClientIds)).toEqual(
            new Set([DASHBOARD_ACCESS_CLIENT_ID])
        )
    })

    function holdReleaseCheck(controller: FakeController): () => void {
        let finish = () => {}
        controller.releaseCheck = new Promise((resolve) => {
            finish = resolve
        })
        return () => act(() => finish())
    }

    it('shows the Release channel and lets the Owner switch it before the update check finishes', async () => {
        const controller = home()
        controller.role = 'owner'
        const finishCheck = holdReleaseCheck(controller)
        renderWithController(<SettingsPage />, controller)

        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(
            screen.getByText('Stable', { selector: 'p' })
        ).toBeInTheDocument()
        expect(
            screen.getByText('Checking for a newer Release…')
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install' })
        ).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Canary' })).toBeEnabled()

        finishCheck()

        expect(
            await screen.findByText('A newer Release is available.')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Install' })
        ).toBeInTheDocument()
    })

    it('shows the Release once the update check finishes on a Controller without the local Release status', async () => {
        const controller = home()
        controller.role = 'owner'
        controller.reportsLocalReleaseStatus = false
        const finishCheck = holdReleaseCheck(controller)
        renderWithController(<SettingsPage />, controller)

        expect(
            await screen.findByText('Reading the installed Release…')
        ).toBeInTheDocument()
        expect(screen.queryByText('2026.11.0')).not.toBeInTheDocument()

        finishCheck()

        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(
            screen.getByText('A newer Release is available.')
        ).toBeInTheDocument()
        expect(controller.releaseStatusRequests).toEqual(['lan'])
    })

    it('installs only the Release it read', async () => {
        const controller = home()
        controller.role = 'owner'
        if (controller.releaseStatus) {
            controller.releaseStatus.availableRelease = {
                platformVersion: '2026.12.0',
            }
        }
        renderWithController(<SettingsPage />, controller)
        fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
        await waitFor(() =>
            expect(controller.releaseUpdates).toEqual([
                { type: 'install', via: 'lan', platformVersion: '2026.12.0' },
            ])
        )
    })

    async function openCanaryWarning(): Promise<HTMLElement> {
        fireEvent.click(await screen.findByRole('button', { name: 'Canary' }))
        return screen.findByRole('alertdialog', {
            name: 'Switch to the Canary channel?',
        })
    }

    it('warns the Owner before switching the Home to Canary', async () => {
        const controller = home()
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        await openCanaryWarning()

        expect(controller.releaseChannelSwitches).toEqual([])
    })

    it('keeps the Home on Stable when the Owner cancels the Canary warning', async () => {
        const controller = home()
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const warning = await openCanaryWarning()
        fireEvent.click(within(warning).getByRole('button', { name: 'Cancel' }))

        await waitFor(() =>
            expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
        )
        expect(controller.releaseChannelSwitches).toEqual([])
    })

    it('switches the Home to Canary once the Owner confirms the warning', async () => {
        const controller = home()
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        await waitFor(() =>
            expect(controller.releaseChannelSwitches).toEqual([
                { channel: 'canary', via: 'lan' },
            ])
        )
        expect(
            await screen.findByRole('button', { name: 'Stable' })
        ).toBeEnabled()
    })

    it('hands the Home to the Canary dashboard once it switches to Canary', async () => {
        const controller = home()
        controller.role = 'owner'
        renderWithController(<SettingsPage />, controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://canary.nemu.test/handoff?controller=lake&path=%2Fsettings`
            )
        )
    })

    it('hands the Home to the Canary dashboard without waiting for the update check', async () => {
        const controller = home()
        controller.role = 'owner'
        holdReleaseCheck(controller)
        renderWithController(<SettingsPage />, controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://canary.nemu.test/handoff?controller=lake&path=%2Fsettings`
            )
        )
    })

    it('tells the Owner when the Home can’t register with the Canary cloud, and stays on Stable', async () => {
        const controller = home()
        controller.role = 'owner'
        controller.canaryConvexReachable = false
        renderWithController(<SettingsPage />, controller)

        const warning = await openCanaryWarning()
        fireEvent.click(
            within(warning).getByRole('button', { name: 'Switch to Canary' })
        )

        expect(
            await screen.findByText(
                'The Home couldn’t register with the Canary cloud service, so it stays on Stable. Try again later.'
            )
        ).toBeInTheDocument()
        expect(controller.releaseChannelSwitches).toEqual([])
        expect(controller.releaseStatus?.channel).toBe('stable')
        expect(nav.leave).not.toHaveBeenCalled()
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
        controller.role = 'owner'
        if (controller.releaseStatus)
            controller.releaseStatus.channel = 'canary'
        renderWithController(<SettingsPage />, controller)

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

    it('goes back to the Stable dashboard once the Canary dashboard switches the Home to Stable', async () => {
        site.channel = 'canary'
        const controller = home()
        controller.role = 'owner'
        if (controller.releaseStatus)
            controller.releaseStatus.channel = 'canary'
        renderWithController(<SettingsPage />, controller)

        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://app.nemu.test/handoff?controller=lake&path=%2Fsettings`
            )
        )
    })

    it('stays when a switch leaves the Home on this dashboard’s channel', async () => {
        const controller = home()
        controller.role = 'owner'
        if (controller.releaseStatus)
            controller.releaseStatus.channel = 'canary'
        renderWithController(<SettingsPage />, controller)

        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))

        await waitFor(() =>
            expect(controller.releaseChannelSwitches).toEqual([
                { channel: 'stable', via: 'lan' },
            ])
        )
        expect(nav.leave).not.toHaveBeenCalled()
    })

    it('switches the Home back to Stable without a warning', async () => {
        const controller = home()
        controller.role = 'owner'
        if (controller.releaseStatus)
            controller.releaseStatus.channel = 'canary'
        renderWithController(<SettingsPage />, controller)

        fireEvent.click(await screen.findByRole('button', { name: 'Stable' }))
        await waitFor(() =>
            expect(controller.releaseChannelSwitches).toEqual([
                { channel: 'stable', via: 'lan' },
            ])
        )
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })

    it('tells the Owner when the Controller does not start the Update', async () => {
        const controller = home()
        controller.role = 'owner'
        if (controller.releaseStatus) {
            controller.releaseStatus.availableRelease = {
                platformVersion: '2026.12.0',
            }
            controller.releaseStatus.rollbackSnapshotAvailable = true
        }
        vi.spyOn(controller, 'startReleaseUpdate').mockReturnValue({
            started: false,
        })
        renderWithController(<SettingsPage />, controller)
        fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
        expect(
            await screen.findByText('The Controller did not start the update')
        ).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Roll back' }))
        expect(
            await screen.findByText('The Controller did not start the rollback')
        ).toBeInTheDocument()
    })

    it('shows a Member the installed Release but hides Owner-only actions', async () => {
        const adaAsMember: HouseholdMember = { ...ADA, role: 'member' }
        renderWithController(
            <SettingsPage />,
            home({ members: [CLEO, adaAsMember] })
        )

        const people = card('People')
        expect(
            await within(people).findByText('Cleo Vance')
        ).toBeInTheDocument()
        expect(
            within(people).getByText('ada@example.com · member')
        ).toBeInTheDocument()
        // A Member can only remove themselves.
        expect(
            within(people).getAllByRole('button', { name: 'Remove' })
        ).toHaveLength(1)
        // Every active Membership can read the installed Release (NEM-95).
        expect(await screen.findByText('2026.11.0')).toBeInTheDocument()
        expect(
            screen.getByText('Stable', { selector: 'p' })
        ).toBeInTheDocument()
        expect(
            screen.queryByText('Invite someone to this home')
        ).not.toBeInTheDocument()
        expect(
            screen.queryByText('Add a device with a code')
        ).not.toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install' })
        ).not.toBeInTheDocument()
    })

    it('shows an Owner how the last Update ended, with the reason in plain words', async () => {
        const controller = home()
        if (controller.releaseStatus) {
            controller.releaseStatus.lastUpdateResult = {
                outcome: 'rolledBack',
                reason: 'healthCheckFailed',
            }
        }
        renderWithController(<SettingsPage />, controller)

        expect(await screen.findByText('Rolled back')).toBeInTheDocument()
        expect(
            screen.getByText('The new Release didn’t pass its health check.')
        ).toBeInTheDocument()
    })

    it('shows a Member how the last Update ended, without the reason', async () => {
        const controller = home({ members: [CLEO, { ...ADA, role: 'member' }] })
        if (controller.releaseStatus) {
            controller.releaseStatus.lastUpdateResult = {
                outcome: 'rolledBack',
                reason: 'healthCheckFailed',
            }
        }
        renderWithController(<SettingsPage />, controller)

        expect(await screen.findByText('Rolled back')).toBeInTheDocument()
        expect(
            await within(card('People')).findByText('Cleo Vance')
        ).toBeInTheDocument()
        expect(
            screen.queryByText('The new Release didn’t pass its health check.')
        ).not.toBeInTheDocument()
    })

    it('shows the Relay connection when the Controller is away from the LAN', async () => {
        renderWithController(<SettingsPage />, home({ lanReachable: false }))

        expect(
            await screen.findByText(
                'Commands pass through the ephemeral Convex relay.'
            )
        ).toBeInTheDocument()
        expect(
            await within(card('People')).findByText('Ada Lovelace')
        ).toBeInTheDocument()
    })

    it('tells the Owner when the installed Release cannot be read', async () => {
        const controller = home()
        controller.releaseStatus = null
        renderWithController(<SettingsPage />, controller)

        expect(
            await screen.findByText('The Updater is unavailable')
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Install' })
        ).not.toBeInTheDocument()
    })
})
