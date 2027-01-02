import { UPDATE_POLL_MS } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { UpdateGate } from './update-gate'

function home(role: SessionRole) {
    const controller = new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        role,
    })
    controller.releaseStatus = {
        platformVersion: '2026.11.0',
        channel: 'stable',
        newerReleaseAvailable: true,
        availableRelease: { platformVersion: '2026.12.0' },
        maintenanceMode: false,
        rollbackSnapshotAvailable: true,
        rollbackStuck: false,
    }
    return controller
}

function renderApp(controller: FakeController) {
    return renderWithController(
        <UpdateGate>
            <p>Home</p>
        </UpdateGate>,
        controller
    )
}

beforeEach(() => {
    localStorage.clear()
})

afterEach(() => {
    vi.useRealTimers()
})

describe('The Updating page', () => {
    it('shows an Owner the install, its step, its measured bar and the target Release', async () => {
        const controller = home('owner')
        controller.startReleaseUpdate({
            type: 'install',
            via: 'lan',
            platformVersion: '2026.12.0',
        })
        controller.advanceUpdate('installing', { done: 2, total: 5 })
        renderApp(controller)

        expect(
            await screen.findByRole('heading', { name: 'Installing an update' })
        ).toBeInTheDocument()
        expect(screen.getByText('Step 2 of 3: Installing')).toBeInTheDocument()
        expect(
            screen.getByRole('progressbar', { name: 'Installing' })
        ).toHaveAttribute('aria-valuenow', '40')
        expect(screen.getByText('2 of 5 services')).toBeInTheDocument()
        expect(screen.getByText('2026.12.0').parentElement).toHaveTextContent(
            /^Installing Release 2026\.12\.0$/
        )
        expect(
            screen.getByText('Controls are paused until the update finishes.')
        ).toBeInTheDocument()
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
        expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('shows a Member the same Update without the Release version', async () => {
        const controller = home('member')
        controller.role = 'owner'
        controller.startReleaseUpdate({
            type: 'install',
            via: 'lan',
            platformVersion: '2026.12.0',
        })
        controller.role = 'member'
        controller.advanceUpdate('preparing', { done: 512, total: 2048 })
        renderApp(controller)

        expect(
            await screen.findByRole('heading', { name: 'Installing an update' })
        ).toBeInTheDocument()
        expect(screen.getByText('Step 1 of 3: Preparing')).toBeInTheDocument()
        expect(screen.getByText('25%')).toBeInTheDocument()
        expect(screen.queryByText(/2026\.12\.0/)).not.toBeInTheDocument()
        expect(
            screen.getByText('Controls are paused until the update finishes.')
        ).toBeInTheDocument()
        expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('counts the health check in seconds', async () => {
        const controller = home('owner')
        controller.startReleaseUpdate({
            type: 'install',
            via: 'lan',
            platformVersion: '2026.12.0',
        })
        controller.advanceUpdate('checkingHealth', { done: 24, total: 60 })
        renderApp(controller)

        expect(
            await screen.findByText('Step 3 of 3: Checking health')
        ).toBeInTheDocument()
        expect(screen.getByText('24 of 60 seconds healthy')).toBeInTheDocument()
    })

    it('tells a rollback from an install', async () => {
        const controller = home('owner')
        controller.startReleaseUpdate({ type: 'rollback', via: 'lan' })
        controller.advanceUpdate('rollingBack', { done: 0, total: 0 })
        renderApp(controller)

        expect(
            await screen.findByRole('heading', {
                name: 'Rolling back to the previous Release',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByText('Step 1 of 2: Rolling back')
        ).toBeInTheDocument()
    })

    it('says a stuck rollback is stuck and that the Controller is retrying', async () => {
        const controller = home('owner')
        controller.startReleaseUpdate({
            type: 'install',
            via: 'lan',
            platformVersion: '2026.12.0',
        })
        controller.finishReleaseUpdate('rollbackStuck')
        renderApp(controller)

        expect(
            await screen.findByRole('heading', {
                name: 'The rollback is stuck',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByText(
                'The Controller couldn’t finish rolling back and is retrying.'
            )
        ).toBeInTheDocument()
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
        expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('shows Restarting… when this browser comes back while Core is down', async () => {
        const controller = home('owner')
        controller.startReleaseUpdate({
            type: 'install',
            via: 'lan',
            platformVersion: '2026.12.0',
        })
        const first = renderApp(controller)
        expect(
            await screen.findByRole('heading', { name: 'Installing an update' })
        ).toBeInTheDocument()
        first.unmount()

        controller.updaterServing = false
        controller.restart()
        renderApp(controller)

        expect(
            await screen.findByRole('heading', { name: 'Installing an update' })
        ).toBeInTheDocument()
        expect(screen.getByText('Restarting…')).toBeInTheDocument()
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
        expect(screen.queryByText(/unreachable/i)).not.toBeInTheDocument()
    })

    for (const { role, outcome, notice } of [
        {
            role: 'owner',
            outcome: 'installed',
            notice: 'Updated to 2026.12.0',
        },
        { role: 'member', outcome: 'installed', notice: 'Updated' },
        { role: 'owner', outcome: 'rolledBack', notice: 'Rolled back' },
    ] as const) {
        it(`hands the app back to a ${role} with “${notice}” when the Update ends`, async () => {
            vi.useFakeTimers({
                toFake: ['setTimeout', 'clearTimeout'],
                shouldAdvanceTime: true,
            })
            const controller = home('owner')
            controller.startReleaseUpdate({
                type: 'install',
                via: 'lan',
                platformVersion: '2026.12.0',
            })
            controller.role = role
            renderApp(controller)
            await screen.findByRole('heading', { name: 'Installing an update' })

            controller.finishReleaseUpdate(outcome)
            await act(() => vi.advanceTimersByTimeAsync(UPDATE_POLL_MS))

            expect(screen.getByText('Home')).toBeInTheDocument()
            expect(screen.getByRole('status')).toHaveTextContent(
                new RegExp(`^${notice}$`)
            )
        })
    }

    it('reads Release status once on connect and not again while idle', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        const controller = home('owner')
        renderApp(controller)
        expect(await screen.findByText('Home')).toBeInTheDocument()
        await vi.waitFor(() =>
            expect(controller.releaseStatusRequests.length).toBeGreaterThan(0)
        )
        const reads = controller.releaseStatusRequests.length

        await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))

        expect(controller.releaseStatusRequests).toHaveLength(reads)
    })
})

describe('During an automatic OS update', () => {
    it('the app stays open when the Controller stops answering during the download, and says when it ends', async () => {
        vi.useFakeTimers({
            toFake: [
                'setTimeout',
                'clearTimeout',
                'setInterval',
                'clearInterval',
            ],
            shouldAdvanceTime: true,
        })
        const controller = home('owner')
        controller.releaseStatus = {
            platformVersion: '2026.11.0',
            channel: 'stable',
            newerReleaseAvailable: false,
            maintenanceMode: false,
            rollbackSnapshotAvailable: true,
            rollbackStuck: false,
            os: {
                osVersion: '0.3.0',
                board: 'pi5',
                osRelease: {
                    result: 'available',
                    osVersion: '0.4.0',
                    releaseNotes: null,
                },
                updateWindow: { start: '03:00', end: '05:00', timezone: 'UTC' },
            },
        }
        controller.beginOsUpdate()
        renderApp(controller)
        expect(await screen.findByText('Home')).toBeInTheDocument()

        controller.updaterServing = false
        controller.restart()
        await act(() => vi.advanceTimersByTimeAsync(2 * UPDATE_POLL_MS))
        expect(screen.getByText('Home')).toBeInTheDocument()

        controller.finishOsUpdate({ outcome: 'installed' })
        await act(() => vi.advanceTimersByTimeAsync(2 * UPDATE_POLL_MS))
        expect(screen.getByText('Home')).toBeInTheDocument()
        expect(screen.getByRole('status')).toHaveTextContent(
            'Your Controller is up to date'
        )
    })
})
