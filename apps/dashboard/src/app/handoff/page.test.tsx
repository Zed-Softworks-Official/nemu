import {
    type AccessClientKeyStore,
    type ChannelHandoffGrant,
    type ControllerConnectors,
    ControllerProvider,
    type ControllerTransport,
    type createMemoryAccessClientKeyStore,
    useController,
} from '@nemu/controller'
import {
    collectFakeChannelHandoff,
    FakeController,
    fakeControllerConnectors,
    createMemoryAccessClientKeyStore as memoryStore,
    pairFakeAccessClient,
} from '@nemu/controller/testing'
import type { ReleaseChannel } from '@nemu/protocol'
import { render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { HandoffSignIn } from '~/components/handoff-sign-in'
import { PairingGate } from '~/components/pairing-gate'
import { handOffToOtherDashboard } from '~/lib/channel-handoff'
import ApproveHandoffPage from './approve/page'
import HandoffPage from './page'

const LAKE = `nemu_${'a'.repeat(32)}`
const CABIN = `nemu_${'b'.repeat(32)}`
const STABLE_URL = 'https://app.nemu.test'
const CANARY_URL = 'https://canary.nemu.test'

type KeyStore = ReturnType<typeof createMemoryAccessClientKeyStore>

/** The dashboard being rendered: its channel, and this browser's keys on its origin. */
const site = vi.hoisted(() => ({
    channel: 'stable' as ReleaseChannel,
    keyStore: null as unknown,
}))
const cloud = vi.hoisted(() => ({
    homes: [] as { controllerId: string; name: string }[],
}))
const nav = vi.hoisted(() => ({
    leave: vi.fn<(url: string) => void>(),
    replace: vi.fn<(path: string) => void>(),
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

vi.mock('~/lib/access-client-keys', () => ({
    get dashboardKeyStore() {
        return site.keyStore
    },
}))

vi.mock('~/lib/navigate-away', () => ({
    navigateAway: (url: string) => nav.leave(url),
}))

vi.mock('next/navigation', () => ({
    useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
}))

/** The Clerk session, and where its sign-in redirect went. */
const account = vi.hoisted(() => ({
    signedIn: true,
    signInFrom: vi.fn<(href: string) => void>(),
}))

vi.mock('@clerk/nextjs', async () => {
    const { useEffect } = await import('react')
    return {
        Show: (props: {
            when: 'signed-in' | 'signed-out'
            children: React.ReactNode
        }) =>
            (props.when === 'signed-in') === account.signedIn
                ? props.children
                : null,
        RedirectToSignIn: () => {
            useEffect(() => account.signInFrom(window.location.href), [])
            return null
        },
        useAuth: () => ({
            isSignedIn: account.signedIn,
            getToken: async (options?: { template?: string }) =>
                `clerk-token/${options?.template}`,
        }),
    }
})

vi.mock('@nemu/cloud', () => ({
    api: { controllers: { listMine: 'controllers.listMine' } },
    useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
    useQuery: () => cloud.homes,
}))

// The fake Controller's grant is a placeholder that only its own helper
// keeps; a real grant goes through `collectChannelHandoff` unchanged.
vi.mock('@nemu/controller', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@nemu/controller')>()),
    collectChannelHandoff: (input: {
        keys: Parameters<typeof collectFakeChannelHandoff>[1]
        keyStore: AccessClientKeyStore
        grant: ChannelHandoffGrant
    }) =>
        collectFakeChannelHandoff(input.keyStore, input.keys, input.grant).then(
            (record) => record.enrollment
        ),
}))

function lake(): FakeController {
    return new FakeController({ controllerId: LAKE })
}

/** Opens `url` on the dashboard for its origin, as a top-level navigation does. */
function arriveAt(url: string, keyStores: Record<ReleaseChannel, KeyStore>) {
    const target = new URL(url)
    site.channel = target.origin === CANARY_URL ? 'canary' : 'stable'
    site.keyStore = keyStores[site.channel]
    window.history.replaceState(
        null,
        '',
        `${target.pathname}${target.search}${target.hash}`
    )
}

function renderPage(page: React.ReactNode, controller: FakeController) {
    return render(
        <ControllerProvider
            accessClientKeyStore={site.keyStore as KeyStore}
            connectors={fakeControllerConnectors(controller)}
        >
            {page}
        </ControllerProvider>
    )
}

const HOP_TIMEOUT = { timeout: 3_000 }

/** Where the page went: another origin's URL, or null for a page of its own. */
async function wentTo(): Promise<string | null> {
    const next = await waitFor(() => {
        const left = nav.leave.mock.lastCall?.[0]
        if (left) return left
        if (nav.replace.mock.calls.length > 0) return null
        throw new Error('still on the page')
    }, HOP_TIMEOUT)
    nav.leave.mockClear()
    return next
}

/**
 * Signs in from the handoff page the browser is on, signed out. Like the
 * real sign-in, it comes back to the page without its fragment.
 */
async function signInFrom(
    url: string,
    view: { unmount: () => void }
): Promise<string> {
    await waitFor(
        () => expect(account.signInFrom).toHaveBeenCalled(),
        HOP_TIMEOUT
    )
    view.unmount()
    account.signInFrom.mockClear()
    account.signedIn = true
    const back = new URL(url)
    back.hash = ''
    return back.toString()
}

/** The handoff page `url` opens, behind the handoff pages' sign-in. */
function handoffPage(url: string): React.ReactNode {
    return (
        <HandoffSignIn>
            {new URL(url).pathname.endsWith('/approve') ? (
                <ApproveHandoffPage />
            ) : (
                <HandoffPage />
            )}
        </HandoffSignIn>
    )
}

/**
 * Runs the dashboard page each top-level navigation lands on, until one
 * opens a page in its own dashboard or the handoff comes back failed.
 * With `signedOutAt`, the browser is signed out when it reaches that
 * handoff page with its offer or grant, and signs in there.
 */
async function followHandoff(
    start: string,
    controller: FakeController,
    keyStores: Record<ReleaseChannel, KeyStore>,
    signedOutAt?: 'offer' | 'grant'
): Promise<void> {
    let url = start
    for (let hop = 0; hop < 5; hop += 1) {
        arriveAt(url, keyStores)
        if (new URL(url).searchParams.has('failed')) return
        if (signedOutAt && new URL(url).hash.startsWith(`#${signedOutAt}=`)) {
            account.signedIn = false
            signedOutAt = undefined
            url = await signInFrom(
                url,
                renderPage(handoffPage(url), controller)
            )
            arriveAt(url, keyStores)
        }
        const view = renderPage(handoffPage(url), controller)
        await pairWhenAsked()
        const next = await wentTo()
        view.unmount()
        if (next === null) return
        url = next
    }
    throw new Error('the handoff never settled')
}

/**
 * Presses Pair when an approve page asks, as a person who started the
 * handoff on the other dashboard does.
 */
async function pairWhenAsked(): Promise<void> {
    const pair = await waitFor(() => {
        const asked = screen.queryByRole('button', { name: 'Pair' })
        if (asked) return asked
        if (nav.leave.mock.calls.length > 0) return null
        if (nav.replace.mock.calls.length > 0) return null
        throw new Error('still on the page')
    }, HOP_TIMEOUT)
    pair?.click()
}

/** Whether `keyStore` reaches the Controller with a working Access Client. */
async function connectsWith(
    keyStore: KeyStore,
    controller: FakeController
): Promise<void> {
    function SystemStatus() {
        const { status, getSystemStatus } = useController()
        useEffect(() => {
            if (status.mode === 'lan' || status.mode === 'relay') {
                void getSystemStatus()
            }
        }, [status.mode, getSystemStatus])
        return null
    }
    localStorage.setItem('nemu.controller.id', LAKE)
    render(
        <ControllerProvider
            accessClientKeyStore={keyStore}
            connectors={fakeControllerConnectors(controller)}
        >
            <SystemStatus />
        </ControllerProvider>
    )
    await waitFor(() =>
        expect(controller.systemStatusRequests.length).toBeGreaterThan(0)
    )
}

beforeEach(() => {
    account.signedIn = true
    account.signInFrom.mockReset()
    vi.restoreAllMocks()
    cloud.homes = [{ controllerId: LAKE, name: 'Lake House' }]
    nav.leave.mockReset()
    nav.replace.mockReset()
    localStorage.clear()
    sessionStorage.clear()
})

describe('Channel handoff', () => {
    it('pairs the Canary dashboard through the Stable one and opens the same path', async () => {
        const controller = lake()
        const stable = memoryStore()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, stable)

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2Fdevices%3Froom%3Dkitchen`,
            controller,
            { stable, canary }
        )

        expect(nav.replace).toHaveBeenCalledWith('/devices?room=kitchen')
        expect(controller.channelHandoffs).toEqual([
            expect.objectContaining({
                offer: expect.objectContaining({
                    dashboard: 'canary',
                    pairingToken: 'clerk-token/nemu-pairing',
                }),
            }),
        ])
        expect(await canary.loadPending(LAKE)).toBeNull()
        await connectsWith(canary, controller)
    })

    it('pairs the Stable dashboard through the Canary one', async () => {
        const controller = lake()
        const stable = memoryStore()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, canary)

        await followHandoff(
            `${STABLE_URL}/handoff?controller=${LAKE}&path=%2Fsettings`,
            controller,
            { stable, canary }
        )

        expect(nav.replace).toHaveBeenCalledWith('/settings')
        expect(controller.channelHandoffs).toEqual([
            expect.objectContaining({
                offer: expect.objectContaining({ dashboard: 'stable' }),
            }),
        ])
        await connectsWith(stable, controller)
    })

    it('skips approval when this dashboard already has access to the Home', async () => {
        const controller = lake()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, canary)

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2Frooms`,
            controller,
            { stable: memoryStore(), canary }
        )

        expect(nav.replace).toHaveBeenCalledWith('/rooms')
        expect(controller.channelHandoffs).toEqual([])
    })

    it('asks to pair on the Home network when neither dashboard has access', async () => {
        const controller = lake()

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F`,
            controller,
            { stable: memoryStore(), canary: memoryStore() }
        )
        expect(nav.replace).not.toHaveBeenCalled()
        expect(window.location.pathname).toBe('/handoff')
        renderPage(<HandoffPage />, controller)

        expect(
            await screen.findByRole('heading', {
                name: 'Pair on your Home network',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: 'Pair this browser' })
        ).toHaveAttribute('href', '/setup')
        expect(
            screen.getByRole('link', { name: /app\.nemu\.test/ })
        ).toHaveAttribute('href', `${STABLE_URL}/?stay=1`)
        expect(controller.channelHandoffs).toEqual([])
    })

    it('says so, with a way back, when the Controller refuses the handoff', async () => {
        const controller = lake()
        controller.channelHandoffRefusal = 'channel_handoff_other_account'
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F`,
            controller,
            { stable, canary: memoryStore() }
        )
        renderPage(<HandoffPage />, controller)

        expect(
            await screen.findByRole('heading', {
                name: 'This dashboard couldn’t be paired',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: /app\.nemu\.test/ })
        ).toHaveAttribute('href', `${STABLE_URL}/?stay=1`)
    })

    it('sends a direct visit to the Canary dashboard without access through the Stable one', async () => {
        const controller = lake()
        const stable = memoryStore()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, stable)
        arriveAt(`${CANARY_URL}/energy`, { stable, canary })

        const gate = renderPage(
            <PairingGate>
                <p>Home</p>
            </PairingGate>,
            controller
        )
        await waitFor(() => expect(nav.replace).toHaveBeenCalled())
        gate.unmount()
        const handoff = nav.replace.mock.lastCall?.[0]
        expect(handoff).toBe(`/handoff?controller=${LAKE}&path=%2Fenergy`)
        nav.replace.mockClear()

        await followHandoff(`${CANARY_URL}${handoff}`, controller, {
            stable,
            canary,
        })

        expect(nav.replace).toHaveBeenCalledWith('/energy')
        await connectsWith(canary, controller)
    })

    it('keeps a direct visit with ?stay=1 on the Canary dashboard', async () => {
        const controller = lake()
        arriveAt(`${CANARY_URL}/?stay=1`, {
            stable: memoryStore(),
            canary: memoryStore(),
        })

        renderPage(
            <PairingGate>
                <p>Home</p>
            </PairingGate>,
            controller
        )

        await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/setup'))
    })

    it('says a Home the Canary Convex doesn’t list isn’t on Canary, without redirecting', async () => {
        const controller = new FakeController({ controllerId: CABIN })
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        arriveAt(`${CANARY_URL}/handoff?controller=${CABIN}&path=%2Fdevices`, {
            stable,
            canary: memoryStore(),
        })

        renderPage(<HandoffPage />, controller)

        expect(
            await screen.findByRole('heading', {
                name: 'This Home isn’t on Canary',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: 'Open on app.nemu.test' })
        ).toHaveAttribute('href', `${STABLE_URL}/devices?stay=1`)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(nav.leave).not.toHaveBeenCalled()
        expect(nav.replace).not.toHaveBeenCalled()
        expect(controller.channelHandoffs).toEqual([])
    })
})

describe('Switching Homes from the sidebar', () => {
    it('on the Stable dashboard, sends a Home this browser isn’t paired with straight to pairing', async () => {
        const controller = lake()
        const keyStores = { stable: memoryStore(), canary: memoryStore() }
        arriveAt(
            `${STABLE_URL}/handoff?controller=${LAKE}&path=%2Fdevices&switch=1`,
            keyStores
        )

        renderPage(<HandoffPage />, controller)

        await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/setup'))
        expect(nav.leave).not.toHaveBeenCalled()
        expect(await keyStores.stable.loadPending(LAKE)).toBeNull()
        expect(controller.channelHandoffs).toEqual([])
    })

    it('on the Canary dashboard, still pairs a Home through the Stable one', async () => {
        const controller = lake()
        const stable = memoryStore()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, stable)

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2Fenergy&switch=1`,
            controller,
            { stable, canary }
        )

        expect(nav.replace).toHaveBeenCalledWith('/energy')
        expect(controller.channelHandoffs).toHaveLength(1)
    })

    it('opens a paired Home whose Controller is offline at once, without waiting to reach it', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        arriveAt(
            `${STABLE_URL}/handoff?controller=${LAKE}&path=%2Frooms&switch=1`,
            { stable, canary: memoryStore() }
        )
        const reaching = fakeControllerConnectors(controller)
        const neverAnswers = (transport: ControllerTransport | null) =>
            transport &&
            Object.assign(transport, {
                connect: () => new Promise<void>(() => {}),
            })
        const offline: ControllerConnectors = {
            ...reaching,
            createLocalLinkTransport: (input) =>
                neverAnswers(reaching.createLocalLinkTransport(input)),
            createRelayTransport: (input) =>
                neverAnswers(reaching.createRelayTransport(input)),
        }
        const dashboard = (page: React.ReactNode) => (
            <ControllerProvider
                accessClientKeyStore={stable}
                connectors={offline}
            >
                {page}
            </ControllerProvider>
        )
        const view = render(dashboard(null))
        await new Promise((resolve) => setTimeout(resolve, 50))

        view.rerender(dashboard(<HandoffPage />))

        await waitFor(
            () => expect(nav.replace).toHaveBeenCalledWith('/rooms'),
            {
                timeout: 500,
            }
        )
        expect(localStorage.getItem('nemu.controller.id')).toBe(LAKE)
    })
})

describe('Approving an offer', () => {
    /** An approve link for an offer from the Canary dashboard, as anyone could send one. */
    async function canaryOffer(controller: FakeController, stable: KeyStore) {
        const keyStores = { stable, canary: memoryStore() }
        arriveAt(`${CANARY_URL}/handoff?controller=${LAKE}&path=%2F`, keyStores)
        const start = renderPage(handoffPage(window.location.href), controller)
        const approve = await wentTo()
        start.unmount()
        if (!approve) throw new Error('never sent to approve')
        sessionStorage.clear()
        arriveAt(approve, keyStores)
        return approve
    }

    it('asks before pairing the other dashboard when this one didn’t start the handoff', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const approve = await canaryOffer(controller, stable)

        renderPage(handoffPage(approve), controller)

        const pair = await screen.findByRole('button', { name: 'Pair' })
        expect(
            screen.getByRole('heading', {
                name: 'Pair canary.nemu.test with Lake House?',
            })
        ).toBeInTheDocument()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(controller.channelHandoffs).toEqual([])
        expect(nav.leave).not.toHaveBeenCalled()

        pair.click()

        expect(await wentTo()).toMatch(`${CANARY_URL}/handoff?`)
        expect(controller.channelHandoffs).toHaveLength(1)
    })

    it('sends a cancelled handoff back refused, without pairing', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const approve = await canaryOffer(controller, stable)

        renderPage(handoffPage(approve), controller)
        ;(await screen.findByRole('button', { name: 'Cancel' })).click()

        expect(await wentTo()).toBe(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F&failed=refused`
        )
        expect(controller.channelHandoffs).toEqual([])
    })

    it('approves at once, only once, when this dashboard sent the Home to the other one', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const approve = await canaryOffer(controller, stable)
        arriveAt(`${STABLE_URL}/settings`, { stable, canary: memoryStore() })
        handOffToOtherDashboard(LAKE, '/settings')
        nav.leave.mockClear()
        arriveAt(approve, { stable, canary: memoryStore() })

        const first = renderPage(handoffPage(approve), controller)

        expect(await wentTo()).toMatch(`${CANARY_URL}/handoff?`)
        expect(controller.channelHandoffs).toHaveLength(1)
        first.unmount()
        arriveAt(approve, { stable, canary: memoryStore() })
        renderPage(handoffPage(approve), controller)
        expect(
            await screen.findByRole('button', { name: 'Pair' })
        ).toBeInTheDocument()
        expect(controller.channelHandoffs).toHaveLength(1)
    })

    it('asks when this dashboard sent a different Home to the other one', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const approve = await canaryOffer(controller, stable)
        handOffToOtherDashboard(CABIN, '/')
        nav.leave.mockClear()

        renderPage(handoffPage(approve), controller)

        expect(
            await screen.findByRole('button', { name: 'Pair' })
        ).toBeInTheDocument()
        expect(controller.channelHandoffs).toEqual([])
    })

    it('sends a Controller refusal back refused', async () => {
        const controller = lake()
        controller.channelHandoffRefusal = 'channel_handoff_other_account'
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const approve = await canaryOffer(controller, stable)

        renderPage(handoffPage(approve), controller)
        ;(await screen.findByRole('button', { name: 'Pair' })).click()

        expect(await wentTo()).toBe(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F&failed=refused`
        )
    })

    it('sends a Home it can’t reach back unreachable, not refused', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const approve = await canaryOffer(controller, stable)
        vi.spyOn(controller, 'approveChannelHandoff').mockImplementation(() => {
            throw new Error('the Local link dropped')
        })

        renderPage(handoffPage(approve), controller)
        ;(await screen.findByRole('button', { name: 'Pair' })).click()

        expect(await wentTo()).toBe(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F&failed=unreachable`
        )
    })
})

describe('A broken handoff link', () => {
    async function expectBrokenLink(url: string, page: React.ReactNode) {
        arriveAt(url, { stable: memoryStore(), canary: memoryStore() })

        renderPage(page, lake())

        expect(
            await screen.findByRole('heading', {
                name: 'This handoff link is broken',
            })
        ).toBeInTheDocument()
        expect(screen.queryByText(/refused/)).not.toBeInTheDocument()
        expect(window.location.hash).toBe('')
        expect(
            screen.getByRole('link', { name: 'Pair this browser' })
        ).toHaveAttribute('href', '/setup')
        expect(
            screen.getByRole('link', { name: /^Open .*nemu\.test$/ })
        ).toBeInTheDocument()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(nav.leave).not.toHaveBeenCalled()
        expect(nav.replace).not.toHaveBeenCalled()
    }

    it('says so on /handoff without a valid Home', async () => {
        await expectBrokenLink(
            `${CANARY_URL}/handoff?controller=nemu_short&path=%2F`,
            <HandoffPage />
        )
    })

    it('says so on /handoff with a grant that doesn’t parse', async () => {
        await expectBrokenLink(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F#grant=%7Bnope`,
            <HandoffPage />
        )
    })

    it('says so on /handoff/approve without a Home', async () => {
        await expectBrokenLink(
            `${STABLE_URL}/handoff/approve?path=%2F`,
            <ApproveHandoffPage />
        )
    })

    it('says so on /handoff/approve with an offer that doesn’t parse', async () => {
        await expectBrokenLink(
            `${STABLE_URL}/handoff/approve?controller=${LAKE}&path=%2F#offer=%7B%22dashboard%22%3A1%7D`,
            <ApproveHandoffPage />
        )
    })

    it('says so on /handoff/approve without an offer', async () => {
        await expectBrokenLink(
            `${STABLE_URL}/handoff/approve?controller=${LAKE}&path=%2F`,
            <ApproveHandoffPage />
        )
    })
})

describe('A Channel handoff through sign-in', () => {
    it('approves an offer the Stable dashboard got while signed out, once signed in', async () => {
        const controller = lake()
        const stable = memoryStore()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, stable)

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2Fdevices`,
            controller,
            { stable, canary },
            'offer'
        )

        expect(nav.replace).toHaveBeenCalledWith('/devices')
        await connectsWith(canary, controller)
    })

    it('collects a grant the Canary dashboard got while signed out, once signed in', async () => {
        const controller = lake()
        const stable = memoryStore()
        const canary = memoryStore()
        await pairFakeAccessClient(controller, stable)

        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2Frooms`,
            controller,
            { stable, canary },
            'grant'
        )

        expect(nav.replace).toHaveBeenCalledWith('/rooms')
        expect(controller.channelHandoffs).toHaveLength(1)
        await connectsWith(canary, controller)
    })

    it('uses a kept offer only once', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        await followHandoff(
            `${CANARY_URL}/handoff?controller=${LAKE}&path=%2F`,
            controller,
            { stable, canary: memoryStore() },
            'offer'
        )
        expect(controller.channelHandoffs).toHaveLength(1)

        arriveAt(`${STABLE_URL}/handoff/approve?controller=${LAKE}&path=%2F`, {
            stable,
            canary: memoryStore(),
        })
        renderPage(handoffPage(window.location.href), controller)

        expect(
            await screen.findByRole('heading', {
                name: 'This handoff link is broken',
            })
        ).toBeInTheDocument()
        expect(controller.channelHandoffs).toHaveLength(1)
    })

    it('drops a kept offer that waited too long for sign-in', async () => {
        const controller = lake()
        const stable = memoryStore()
        await pairFakeAccessClient(controller, stable)
        const keyStores = { stable, canary: memoryStore() }
        arriveAt(`${CANARY_URL}/handoff?controller=${LAKE}&path=%2F`, keyStores)
        const start = renderPage(handoffPage(window.location.href), controller)
        const approve = await wentTo()
        start.unmount()
        if (!approve) throw new Error('never sent to approve')
        arriveAt(approve, keyStores)
        account.signedIn = false
        const back = await signInFrom(
            approve,
            renderPage(handoffPage(approve), controller)
        )
        const later = Date.now() + 11 * 60_000
        vi.spyOn(Date, 'now').mockReturnValue(later)
        arriveAt(back, keyStores)

        renderPage(handoffPage(back), controller)

        expect(
            await screen.findByRole('heading', {
                name: 'This handoff link is broken',
            })
        ).toBeInTheDocument()
        expect(controller.channelHandoffs).toEqual([])
        vi.restoreAllMocks()
        renderPage(handoffPage(back), controller)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(controller.channelHandoffs).toEqual([])
    })
})
