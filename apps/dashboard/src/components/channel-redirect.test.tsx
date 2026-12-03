import { FakeController } from '@nemu/controller/testing'
import type { ReleaseChannel } from '@nemu/protocol'
import { screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { ChannelRedirect } from './channel-redirect'

const LAKE = `nemu_${'a'.repeat(32)}`

const site = vi.hoisted(() => ({ channel: 'stable' as ReleaseChannel }))
const nav = vi.hoisted(() => ({ leave: vi.fn<(url: string) => void>() }))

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

function homeOn(channel: ReleaseChannel | null): FakeController {
    const controller = new FakeController({
        controllerId: LAKE,
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
    })
    controller.systemStatus.identity.controllerId = LAKE
    controller.systemStatus.identity.releaseChannel = channel
    return controller
}

function openOn(dashboard: ReleaseChannel, path: string) {
    site.channel = dashboard
    window.history.replaceState(null, '', path)
}

/** Long enough for a connected dashboard to have redirected, as the redirect tests show. */
async function settled() {
    await new Promise((resolve) => setTimeout(resolve, 200))
}

beforeEach(() => {
    nav.leave.mockReset()
    sessionStorage.clear()
})

describe('ChannelRedirect', () => {
    it('hands a Canary Home on the Stable dashboard to the Canary dashboard at the same path', async () => {
        openOn('stable', '/devices?room=kitchen')

        renderWithController(
            <ChannelRedirect>
                <p>Devices</p>
            </ChannelRedirect>,
            homeOn('canary')
        )

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://canary.nemu.test/handoff?controller=${LAKE}&path=%2Fdevices%3Froom%3Dkitchen`
            )
        )
        expect(screen.getByText('Devices')).toBeInTheDocument()
    })

    it('hands a Stable Home on the Canary dashboard back to the Stable dashboard', async () => {
        openOn('canary', '/rooms')

        renderWithController(
            <ChannelRedirect>Rooms</ChannelRedirect>,
            homeOn('stable')
        )

        await waitFor(() =>
            expect(nav.leave).toHaveBeenCalledWith(
                `https://app.nemu.test/handoff?controller=${LAKE}&path=%2Frooms`
            )
        )
    })

    it('stays while the Controller reports no Release channel', async () => {
        openOn('stable', '/')
        const controller = homeOn(null)

        renderWithController(
            <ChannelRedirect>Home</ChannelRedirect>,
            controller
        )

        await settled()
        expect(controller.systemStatusRequests).not.toEqual([])
        expect(nav.leave).not.toHaveBeenCalled()
    })

    it('stays when the Home is on this dashboard’s channel', async () => {
        openOn('canary', '/')
        const controller = homeOn('canary')

        renderWithController(
            <ChannelRedirect>Home</ChannelRedirect>,
            controller
        )

        await settled()
        expect(controller.systemStatusRequests).not.toEqual([])
        expect(nav.leave).not.toHaveBeenCalled()
    })

    it('stays for the visit when opened with ?stay=1', async () => {
        openOn('stable', '/?stay=1')
        const controller = homeOn('canary')

        const first = renderWithController(
            <ChannelRedirect>Home</ChannelRedirect>,
            controller
        )
        await settled()
        first.unmount()
        openOn('stable', '/devices')
        const later = homeOn('canary')
        renderWithController(<ChannelRedirect>Devices</ChannelRedirect>, later)

        await settled()
        expect(nav.leave).not.toHaveBeenCalled()
    })
})
