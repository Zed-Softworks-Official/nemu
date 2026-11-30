import type {
    AccessClientKeyStore,
    LocalPairingProgress,
    PairLocallyInput,
} from '@nemu/controller'
import { ApiError, type IdentifyResponse } from '@nemu/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import SetupPage from './page'

const HOME = 'nemu_25d5ba67a8c15121c405e90e7fdffe80'
const FOUND_ON_LAN = 'https://192.168.1.60:6368'

const keys = vi.hoisted(() => ({ supported: true }))
const router = vi.hoisted(() => ({
    replace: vi.fn(),
    push: vi.fn(),
    refresh: vi.fn(),
}))
const cloud = vi.hoisted(() => ({
    invitations: [] as Array<{
        controllerId: string
        invitationId: string
        homeName: string
        lanHostname?: string
    }>,
    homes: [] as Array<{ controllerId: string }>,
}))
const lan = vi.hoisted(() => ({
    identify: vi.fn<(baseUrl: string) => Promise<IdentifyResponse>>(),
    pair: vi.fn<
        (baseUrl: string, input: PairLocallyInput) => Promise<unknown>
    >(),
}))

vi.mock('next/navigation', () => ({
    useRouter: () => router,
}))

vi.mock('@clerk/nextjs', () => ({
    useAuth: () => ({
        isSignedIn: true,
        getToken: async (options?: { template?: string }) =>
            `clerk-token/${options?.template}`,
    }),
}))

vi.mock('@nemu/cloud', () => ({
    api: {
        controllers: {
            listMine: 'controllers.listMine',
        },
        invitations: { listMine: 'invitations.listMine' },
    },
    useConvex: () => ({
        query: vi.fn(async (name: string) =>
            name === 'controllers.listMine' ? cloud.homes : null
        ),
    }),
    useQuery: (name: string) =>
        name === 'invitations.listMine' ? cloud.invitations : [],
}))

vi.mock('@nemu/controller', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@nemu/controller')>()),
    useController: () => ({ reprobe: vi.fn(async () => {}) }),
    discoverController: async () => ({
        baseUrl: FOUND_ON_LAN,
        health: { status: 'ok' },
    }),
    identifyController: (baseUrl: string) => lan.identify(baseUrl),
    pairLocally: (baseUrl: string, input: PairLocallyInput) =>
        lan.pair(baseUrl, input),
}))

vi.mock('~/lib/access-client-keys', () => ({
    dashboardKeyStore: {
        supported: async () => keys.supported,
        load: async () => null,
        save: async () => {},
        generate: async () => {
            throw new Error('not used')
        },
        clear: async () => {},
    },
}))

/** Keeps what a granted pairing would, so the state machine commits it. */
async function grant(keyStore: AccessClientKeyStore) {
    await keyStore.save({
        keys: {} as never,
        enrollment: {
            controllerId: HOME,
            accessClientId: 'browser',
            membershipId: 'mem_1',
            grant: 'grant',
            controllerSigningKey: new Uint8Array(32),
            controllerEncryptionKey: new Uint8Array(32),
        },
    })
}

function refuse(code: string) {
    lan.pair.mockImplementation(async () => {
        throw new ApiError(code, code)
    })
}

function inviteToLakeHouse() {
    cloud.invitations = [
        {
            controllerId: HOME,
            invitationId: 'invitation-1',
            homeName: 'Lake House',
            lanHostname: 'lake.lan.nemu.sh',
        },
    ]
}

beforeEach(() => {
    keys.supported = true
    cloud.invitations = []
    cloud.homes = [{ controllerId: HOME }]
    localStorage.clear()
    sessionStorage.clear()
    window.history.replaceState({}, '', '/setup')
    router.replace.mockReset()
    lan.identify.mockReset()
    lan.identify.mockResolvedValue({
        registered: true as const,
        controllerId: HOME,
        name: 'Lake House',
    })
    lan.pair.mockReset()
    lan.pair.mockImplementation(async (_url, input) => grant(input.keyStore))
})

describe('SetupPage', () => {
    it('tells a browser without Web Crypto Ed25519 and X25519 to use a current browser', async () => {
        keys.supported = false

        render(<SetupPage />)

        expect(
            await screen.findByText(
                'This browser can’t keep the keys Nemu needs to pair. On iPhone or iPad, use the Nemu app instead. On a computer, use Chrome, Edge or Firefox.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Find controller' })
        ).not.toBeInTheDocument()
    })

    it('asks for no Pairing code anywhere', async () => {
        inviteToLakeHouse()
        lan.pair.mockImplementation(() => new Promise(() => {}))

        render(<SetupPage />)

        expect(
            await screen.findByRole('button', { name: 'Find controller' })
        ).toBeInTheDocument()
        expect(screen.queryByLabelText('Pairing code')).not.toBeInTheDocument()
        expect(screen.queryByText(/6-digit/)).not.toBeInTheDocument()
        expect(screen.queryByText(/pairing code/i)).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Join Lake House' }))
        expect(
            await screen.findByText('Checking Lake House with Nemu cloud…')
        ).toBeInTheDocument()
        expect(screen.queryByLabelText('Pairing code')).not.toBeInTheDocument()
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('joins an Invitation at the Home’s issued hostname with the pairing token', async () => {
        inviteToLakeHouse()
        // Only the Home answers; other candidates are elsewhere.
        lan.identify.mockImplementation(async (url) => {
            if (url !== 'https://lake.lan.nemu.sh:6368') {
                throw new ApiError('network_error', 'down')
            }
            return {
                registered: true as const,
                controllerId: HOME,
                name: 'Lake House',
            }
        })

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
        const [baseUrl, input] = lan.pair.mock.calls[0] ?? []
        expect(baseUrl).toBe('https://lake.lan.nemu.sh:6368')
        expect(input?.controllerId).toBe(HOME)
        expect(await input?.getToken({ template: 'nemu-pairing' })).toBe(
            'clerk-token/nemu-pairing'
        )
    })

    it('tells an invitee who is away from the Home network to pair at home', async () => {
        inviteToLakeHouse()
        lan.identify.mockRejectedValue(new ApiError('network_error', 'down'))

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        expect(
            await screen.findByText(/Pair at home: join this Home’s Wi-Fi/)
        ).toBeInTheDocument()
        expect(lan.pair).not.toHaveBeenCalled()
    })

    it('waits for approval and continues on its own once approved', async () => {
        inviteToLakeHouse()
        let approve: () => void = () => {}
        lan.pair.mockImplementation(async (_url, input) => {
            const progress: LocalPairingProgress = input
            progress.onStep?.({ step: 'pairing' })
            progress.onStep?.({
                step: 'awaitingApproval',
                approvalId: 'apr_1',
                expiresAt: '2026-11-29T10:05:00.000Z',
            })
            await new Promise<void>((resolve) => {
                approve = resolve
            })
            await grant(input.keyStore)
        })

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        expect(
            await screen.findByText('Waiting for approval')
        ).toBeInTheDocument()
        expect(
            screen.getByText(/continues on its own once it is approved/)
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Cancel' })
        ).toBeInTheDocument()
        expect(router.replace).not.toHaveBeenCalledWith('/')

        approve()

        await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
    })

    it.each([
        ['approval_denied', 'This device was denied.'],
        ['approval_expired', /Nobody approved this device within 5 minutes/],
    ])('says so when the approval request is %s', async (code, message) => {
        inviteToLakeHouse()
        refuse(code)

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        expect(await screen.findByText(message)).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Try again' })
        ).toBeInTheDocument()
    })

    it('says this isn’t the Home’s Controller when its key does not derive its ID', async () => {
        inviteToLakeHouse()
        refuse('controller_id_mismatch')

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        expect(
            await screen.findByText(/This isn’t your Home’s Controller/)
        ).toBeInTheDocument()
    })

    it('opens a claim link’s Controller and shows that it can be claimed', async () => {
        window.history.replaceState(
            {},
            '',
            `/setup?controller=${encodeURIComponent('https://192.168.1.50:6368')}`
        )
        lan.identify.mockResolvedValue({
            registered: true,
            controllerId: HOME,
            name: 'New Controller',
            claimable: true,
        })

        render(<SetupPage />)

        expect(
            await screen.findByText('Claim New Controller')
        ).toBeInTheDocument()
        expect(
            screen.getByText(/has no Owner yet\. Claim it to make it your Home/)
        ).toBeInTheDocument()
        fireEvent.click(
            screen.getByRole('button', { name: 'Claim controller' })
        )

        await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
        expect(lan.pair.mock.calls[0]?.[0]).toBe('https://192.168.1.50:6368')
        expect(lan.pair.mock.calls[0]?.[1].controllerId).toBe(HOME)
    })

    it('shows a claim link’s Controller as still connecting until it registers', async () => {
        window.history.replaceState(
            {},
            '',
            `/setup?controller=${encodeURIComponent('https://192.168.1.50:6368')}`
        )
        lan.identify.mockResolvedValueOnce({
            registered: false,
            name: 'New Controller',
        })
        lan.identify.mockResolvedValue({
            registered: true,
            controllerId: HOME,
            name: 'New Controller',
            claimable: true,
        })

        render(<SetupPage />)

        expect(
            await screen.findByText(/still connecting to Nemu cloud/)
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Claim controller' })
        ).not.toBeInTheDocument()
        expect(
            await screen.findByRole(
                'button',
                { name: 'Claim controller' },
                { timeout: 5_000 }
            )
        ).toBeInTheDocument()
    })

    it('shows a Controller found on the LAN as still connecting until it registers', async () => {
        lan.identify.mockResolvedValueOnce({
            registered: false,
            name: 'New Controller',
        })
        lan.identify.mockResolvedValue({
            registered: true,
            controllerId: HOME,
            name: 'New Controller',
            claimable: true,
        })
        render(<SetupPage />)

        fireEvent.click(
            await screen.findByRole('button', { name: 'Find controller' })
        )

        expect(
            await screen.findByText(/still connecting to Nemu cloud/)
        ).toBeInTheDocument()
        fireEvent.click(
            await screen.findByRole(
                'button',
                { name: 'Claim controller' },
                { timeout: 5_000 }
            )
        )
        await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
        expect(lan.pair.mock.calls[0]?.[0]).toBe(FOUND_ON_LAN)
    }, 10_000)

    it('names the host command when the Claim window has closed', async () => {
        window.history.replaceState(
            {},
            '',
            `/setup?controller=${encodeURIComponent('https://abc.lan.nemu.sh:6368')}`
        )
        lan.identify.mockResolvedValue({
            registered: true,
            controllerId: HOME,
            name: 'New Controller',
            claimable: false,
        })
        refuse('claim_window_closed')

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Pair controller' })
        )

        expect(
            await screen.findByText(/nemu-core claim open/)
        ).toBeInTheDocument()
    })

    it('says to finish install first for an unregistered Controller', async () => {
        window.history.replaceState(
            {},
            '',
            `/setup?controller=${encodeURIComponent('https://abc.lan.nemu.sh:6368')}`
        )
        lan.identify.mockResolvedValue({
            registered: true,
            controllerId: HOME,
            name: 'New Controller',
            claimable: true,
        })
        refuse('controller_unregistered')

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Claim controller' })
        )

        expect(
            await screen.findByText(/Finish install first/)
        ).toBeInTheDocument()
    })

    it('ignores a claim link that is not a Controller on this network', async () => {
        window.history.replaceState(
            {},
            '',
            `/setup?controller=${encodeURIComponent('https://evil.example/setup')}`
        )

        render(<SetupPage />)

        expect(
            await screen.findByText(
                /This claim link doesn’t point at a Nemu controller/
            )
        ).toBeInTheDocument()
        expect(lan.identify).not.toHaveBeenCalled()
        expect(
            screen.queryByRole('button', { name: 'Claim controller' })
        ).not.toBeInTheDocument()
    })
})
