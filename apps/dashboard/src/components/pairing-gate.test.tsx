import { ControllerProvider } from '@nemu/controller'
import {
    createMemoryAccessClientKeyStore,
    FakeController,
    fakeControllerConnectors,
    pairFakeAccessClient,
} from '@nemu/controller/testing'
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PairingGate } from './pairing-gate'

const LAKE = `nemu_${'a'.repeat(32)}`
const CABIN = `nemu_${'b'.repeat(32)}`

const nav = vi.hoisted(() => ({ replace: vi.fn() }))
const site = vi.hoisted(() => ({
    channel: 'stable' as 'stable' | 'canary',
    homes: [] as { controllerId: string; name: string }[] | undefined,
    authLoading: false,
}))
const keys = vi.hoisted(() => ({
    store: null as ReturnType<typeof createMemoryAccessClientKeyStore> | null,
}))

vi.mock('next/navigation', () => ({
    usePathname: () => window.location.pathname,
    useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
}))

vi.mock('@nemu/cloud', () => ({
    api: { controllers: { listMine: 'controllers.listMine' } },
    useConvexAuth: () => ({
        isAuthenticated: !site.authLoading,
        isLoading: site.authLoading,
    }),
    useQuery: () => site.homes,
}))

vi.mock('~/lib/dashboard-channel', () => ({
    get DASHBOARD_CHANNEL() {
        return site.channel
    },
    OTHER_DASHBOARD_URL: 'https://app.nemu.test',
}))

vi.mock('~/lib/access-client-keys', () => ({
    get dashboardKeyStore() {
        return keys.store
    },
}))

function lake() {
    return new FakeController({ controllerId: LAKE })
}

function renderGate(controller: FakeController) {
    const keyStore = keys.store
    if (!keyStore) throw new Error('no key store')
    return render(
        <ControllerProvider
            accessClientKeyStore={keyStore}
            connectors={fakeControllerConnectors(controller)}
        >
            <PairingGate withoutHome={{ '/plan': <p>Plan only</p> }}>
                <p>Home</p>
            </PairingGate>
        </ControllerProvider>
    )
}

beforeEach(() => {
    site.channel = 'stable'
    site.authLoading = false
    site.homes = [{ controllerId: LAKE, name: 'Lake House' }]
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
    nav.replace.mockReset()
    keys.store = createMemoryAccessClientKeyStore()
    localStorage.clear()
    localStorage.setItem('nemu.controller.id', LAKE)
})

describe('PairingGate', () => {
    it('opens the dashboard for a browser that holds keys for the Home', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        await pairFakeAccessClient(controller, keyStore)

        renderGate(controller)

        expect(await screen.findByText('Home')).toBeInTheDocument()
        expect(nav.replace).not.toHaveBeenCalled()
    })

    it('shows the Plan, and not setup, to someone with no Home or whose browser was revoked', async () => {
        window.history.replaceState(null, '', '/plan')
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        site.homes = []
        const { unmount } = renderGate(controller)
        expect(await screen.findByText('Plan only')).toBeInTheDocument()
        unmount()

        site.homes = [{ controllerId: LAKE, name: 'Lake House' }]
        const record = await pairFakeAccessClient(controller, keyStore)
        controller.revokeAccessClient(record.enrollment.accessClientId)
        renderGate(controller)
        expect(await screen.findByText('Plan only')).toBeInTheDocument()
        expect(nav.replace).not.toHaveBeenCalled()
    })

    it('opens the Plan page inside the dashboard for a paired browser', async () => {
        window.history.replaceState(null, '', '/plan')
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        await pairFakeAccessClient(controller, keyStore)
        renderGate(controller)
        expect(await screen.findByText('Home')).toBeInTheDocument()
        expect(screen.queryByText('Plan only')).not.toBeInTheDocument()
    })

    it('opens a paired Home before sign-in and the list of Homes from Nemu’s servers arrive', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        await pairFakeAccessClient(controller, keyStore)
        site.authLoading = true
        site.homes = undefined

        renderGate(controller)

        expect(await screen.findByText('Home')).toBeInTheDocument()
        expect(
            screen.queryByText('Checking this browser’s access…')
        ).not.toBeInTheDocument()
    })

    it('still sends a paired browser to setup once Nemu’s servers list none of its Homes', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        await pairFakeAccessClient(controller, keyStore)
        site.homes = undefined
        const { rerender } = renderGate(controller)
        expect(await screen.findByText('Home')).toBeInTheDocument()

        site.homes = []
        rerender(
            <ControllerProvider
                accessClientKeyStore={keyStore}
                connectors={fakeControllerConnectors(controller)}
            >
                <PairingGate>
                    <p>Home</p>
                </PairingGate>
            </ControllerProvider>
        )

        await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/setup'))
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
    })

    it('sends a revoked browser to pair again before the list of Homes from Nemu’s servers arrives', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        const record = await pairFakeAccessClient(controller, keyStore)
        controller.revokeAccessClient(record.enrollment.accessClientId)
        site.homes = undefined

        renderGate(controller)

        await waitFor(() =>
            expect(nav.replace).toHaveBeenCalledWith(
                '/setup?pairAgain=tombstoned_access_client'
            )
        )
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
    })

    it('sends a browser that holds no keys for the Home to pair at home', async () => {
        const controller = lake()

        renderGate(controller)

        expect(
            await screen.findByText('Redirecting to setup…')
        ).toBeInTheDocument()
        await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/setup'))
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
    })

    it('sends a revoked browser to pair again at home, saying why', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        const record = await pairFakeAccessClient(controller, keyStore)
        controller.revokeAccessClient(record.enrollment.accessClientId)

        renderGate(controller)

        await waitFor(() =>
            expect(nav.replace).toHaveBeenCalledWith(
                '/setup?pairAgain=tombstoned_access_client'
            )
        )
        expect(await keyStore.load(LAKE)).toBeNull()
    })

    it('on the Stable dashboard, opens the remembered Home whatever else is listed', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        await pairFakeAccessClient(controller, keyStore)
        site.homes = [
            { controllerId: CABIN, name: 'Cabin' },
            { controllerId: `nemu_${'c'.repeat(32)}`, name: 'Barn' },
        ]

        renderGate(controller)

        expect(await screen.findByText('Home')).toBeInTheDocument()
        expect(nav.replace).not.toHaveBeenCalled()
    })
})

describe('PairingGate on the Canary dashboard', () => {
    beforeEach(() => {
        site.channel = 'canary'
        site.homes = [
            { controllerId: LAKE, name: 'Lake House' },
            { controllerId: CABIN, name: 'Cabin' },
        ]
        localStorage.clear()
    })

    it('keeps the section the user opened when choosing a Canary Home', async () => {
        window.history.replaceState(null, '', '/system/services/zigbee/log')

        renderGate(lake())

        expect(
            await screen.findByRole('link', { name: 'Cabin' })
        ).toHaveAttribute('href', `/handoff?controller=${CABIN}&path=%2Fsystem`)
    })

    it('says it is pairing through the Stable dashboard while it goes to the handoff', async () => {
        site.homes = [{ controllerId: LAKE, name: 'Lake House' }]

        renderGate(lake())

        expect(
            await screen.findByText(
                'Pairing this dashboard through app.nemu.test…'
            )
        ).toBeInTheDocument()
        await waitFor(() =>
            expect(nav.replace).toHaveBeenCalledWith(
                `/handoff?controller=${LAKE}&path=%2F`
            )
        )
    })

    it('lets the Account choose among several Canary Homes', async () => {
        renderGate(lake())

        expect(
            await screen.findByRole('link', { name: 'Lake House' })
        ).toHaveAttribute('href', `/handoff?controller=${LAKE}&path=%2F`)
        expect(screen.getByRole('link', { name: 'Cabin' })).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2F`
        )
        expect(
            screen.getByRole('link', { name: 'app.nemu.test' })
        ).toHaveAttribute('href', 'https://app.nemu.test/?stay=1')
        expect(screen.getByText(/Your other Homes are on/)).toBeInTheDocument()
        expect(nav.replace).not.toHaveBeenCalled()
    })

    it('says a remembered Home isn’t on Canary, with a link and no redirect', async () => {
        const controller = lake()
        const keyStore = keys.store
        if (!keyStore) throw new Error('no key store')
        await pairFakeAccessClient(controller, keyStore)
        localStorage.setItem('nemu.controller.id', LAKE)
        site.homes = [{ controllerId: CABIN, name: 'Cabin' }]
        window.history.replaceState(null, '', '/devices?room=kitchen')

        renderGate(controller)

        expect(
            await screen.findByRole('heading', {
                name: 'This Home isn’t on Canary',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: 'Open on app.nemu.test' })
        ).toHaveAttribute(
            'href',
            'https://app.nemu.test/devices?room=kitchen&stay=1'
        )
        expect(screen.getByRole('link', { name: 'Cabin' })).toBeInTheDocument()
        expect(screen.queryByText('Home')).not.toBeInTheDocument()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(nav.replace).not.toHaveBeenCalled()
    })

    it('sends an Account with no Canary Homes to the no-Homes screen', async () => {
        site.homes = []

        renderGate(lake())

        expect(
            await screen.findByText('None of your Homes are on Canary…')
        ).toBeInTheDocument()
        await waitFor(() =>
            expect(nav.replace).toHaveBeenCalledWith('/no-homes')
        )
    })
})
