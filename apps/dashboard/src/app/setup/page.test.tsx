import {
    type AccessClientKeyStore,
    type ControllerOnYourNetwork,
    getRememberedControllerId,
    type HomeRestoreResult,
    type LocalLink,
    type LocalPairingProgress,
    type OpenWebRtcLinkOptions,
    type PairLocallyInput,
    type RestoreHomeInput,
} from '@nemu/controller'
import { fakeBackupFile } from '@nemu/controller/testing'
import { ApiError } from '@nemu/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setupNotice } from '~/lib/setup-notice'
import SetupPage from './page'

const HOME = 'nemu_25d5ba67a8c15121c405e90e7fdffe80'
const GARAGE = 'nemu_0a1b2c3d4e5f60718293a4b5c6d7e8f9'

const keys = vi.hoisted(() => ({
    supported: true,
    paired: [] as string[],
}))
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
    }>,
    homes: [] as Array<{ controllerId: string; name: string }>,
    client: {
        query: async (name: string) =>
            name === 'controllers.listMine'
                ? cloud.homes
                : name === 'cloudBackups.listMine'
                  ? []
                  : null,
    },
    onYourNetwork:
        vi.fn<
            (options: {
                siteUrl: string
                token: string
            }) => Promise<ControllerOnYourNetwork[]>
        >(),
}))
const network = vi.hoisted(() => ({
    open: vi.fn<(options: OpenWebRtcLinkOptions) => Promise<LocalLink>>(),
    pair: vi.fn<
        (link: LocalLink, input: PairLocallyInput) => Promise<unknown>
    >(),
    restore: vi.fn<(input: RestoreHomeInput) => Promise<HomeRestoreResult>>(),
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
        cloudBackups: {
            listMine: 'cloudBackups.listMine',
            downloadGrant: 'cloudBackups.downloadGrant',
        },
        setup: { postOffer: 'setup.postOffer', answer: 'setup.answer' },
    },
    useConvex: () => cloud.client,
    useQuery: (name: string) =>
        name === 'invitations.listMine'
            ? cloud.invitations
            : name === 'controllers.listMine'
              ? cloud.homes
              : [],
}))

vi.mock('@nemu/controller', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@nemu/controller')>()),
    useController: () => ({ reprobe: vi.fn(async () => {}) }),
    openWebRtcLink: (options: OpenWebRtcLinkOptions) => network.open(options),
    pairOverLocalLink: (link: LocalLink, input: PairLocallyInput) =>
        network.pair(link, input),
    controllersOnYourNetwork: (options: { siteUrl: string; token: string }) =>
        cloud.onYourNetwork(options),
    restoreHomeOverLocalLink: (input: RestoreHomeInput) =>
        network.restore(input),
}))

vi.mock('~/lib/access-client-keys', () => ({
    dashboardBackupKeyStore: {
        load: async () => null,
        save: async () => {},
        clear: async () => {},
    },
    dashboardKeyStore: {
        supported: async () => keys.supported,
        load: async (controllerId: string) =>
            keys.paired.includes(controllerId) ? { controllerId } : null,
        save: async () => {},
        generate: async () => {
            throw new Error('not used')
        },
        clear: async () => {},
    },
}))

function backupFile(controllerId: string): File {
    return new File([fakeBackupFile({ controllerId })], 'old-home.nemubackup')
}

function linkTo(controllerId: string): LocalLink {
    return { controllerId, close: () => {} } as unknown as LocalLink
}

async function grant(keyStore: AccessClientKeyStore, controllerId = HOME) {
    await keyStore.save({
        keys: {} as never,
        enrollment: {
            controllerId,
            accessClientId: 'browser',
            membershipId: 'mem_1',
            grant: 'grant',
            controllerSigningKey: new Uint8Array(32),
            controllerEncryptionKey: new Uint8Array(32),
        },
    })
}

function refuse(code: string) {
    network.pair.mockImplementation(async () => {
        throw new ApiError(code, code)
    })
}

function linksRefused(code: string) {
    network.open.mockImplementation(async () => {
        throw new ApiError(code, code)
    })
}

function inviteToLakeHouse() {
    cloud.invitations = [
        {
            controllerId: HOME,
            invitationId: 'invitation-1',
            homeName: 'Lake House',
        },
    ]
}

function openClaimLink(controller: string) {
    window.history.replaceState(
        {},
        '',
        `/setup?controller=${encodeURIComponent(controller)}`
    )
}

function linkedTo(): string[] {
    return network.open.mock.calls.map(([options]) => options.controllerId)
}

beforeEach(() => {
    keys.supported = true
    keys.paired = []
    cloud.invitations = []
    cloud.homes = [{ controllerId: HOME, name: 'Lake House' }]
    cloud.onYourNetwork.mockReset()
    cloud.onYourNetwork.mockResolvedValue([])
    localStorage.clear()
    sessionStorage.clear()
    window.history.replaceState({}, '', '/setup')
    router.replace.mockReset()
    network.open.mockReset()
    network.open.mockImplementation(async ({ controllerId }) =>
        linkTo(controllerId)
    )
    network.restore.mockReset()
    network.pair.mockReset()
    network.pair.mockImplementation(async (_link, input) =>
        grant(input.keyStore, input.controllerId)
    )
})

describe('SetupPage', () => {
    it('says once when this browser had already been removed', async () => {
        setupNotice.leave('This browser was already removed from Lake House.')
        const { unmount } = render(<SetupPage />)
        expect(
            await screen.findByText(
                'This browser was already removed from Lake House.'
            )
        ).toBeInTheDocument()
        unmount()
        expect(setupNotice.take()).toBeNull()
    })

    it('tells a browser without Web Crypto Ed25519 and X25519 to use a current browser', async () => {
        keys.supported = false

        render(<SetupPage />)

        expect(
            await screen.findByText(
                'This browser can’t keep the keys Nemu needs to pair. On iPhone or iPad, use the Nemu app instead. On a computer, use Chrome, Edge or Firefox.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: /Set up/ })
        ).not.toBeInTheDocument()
    })

    it('asks for no Pairing code, certificate trust or Controller address', async () => {
        inviteToLakeHouse()
        network.pair.mockImplementation(() => new Promise(() => {}))

        render(<SetupPage />)

        expect(
            await screen.findByRole('button', { name: 'Join Lake House' })
        ).toBeInTheDocument()
        expect(screen.queryByLabelText('Pairing code')).not.toBeInTheDocument()
        expect(screen.queryByText(/pairing code/i)).not.toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: /Trust controller/ })
        ).not.toBeInTheDocument()
        expect(screen.queryByText(/certificate/i)).not.toBeInTheDocument()
        expect(
            screen.queryByLabelText(/Controller address/)
        ).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Join Lake House' }))
        expect(
            await screen.findByText('Checking that this is Lake House…')
        ).toBeInTheDocument()
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('joins an Invitation over a Local link to the Home’s Controller with the pairing token', async () => {
        inviteToLakeHouse()

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
        expect(linkedTo()).toEqual([HOME])
        const [link, input] = network.pair.mock.calls[0] ?? []
        expect(link).toMatchObject({ controllerId: HOME })
        expect(input?.controllerId).toBe(HOME)
        expect(await input?.getToken({ template: 'nemu-pairing' })).toBe(
            'clerk-token/nemu-pairing'
        )
    })

    it('tells an invitee who is away from the Home network to pair at home', async () => {
        inviteToLakeHouse()
        linksRefused('network_error')

        render(<SetupPage />)
        fireEvent.click(
            await screen.findByRole('button', { name: 'Join Lake House' })
        )

        expect(
            await screen.findByText(/Pair at home: join this Home’s Wi-Fi/)
        ).toBeInTheDocument()
        expect(network.pair).not.toHaveBeenCalled()
    })

    it('waits for approval and continues on its own once approved', async () => {
        inviteToLakeHouse()
        let approve: () => void = () => {}
        network.pair.mockImplementation(async (_link, input) => {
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
        ['approval_denied', 'Someone in the Home denied this request.'],
        ['approval_expired', /Nobody approved this request within 5 minutes/],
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

    it('pairs a Member’s new browser with a Home the Account belongs to at once, not as a claim', async () => {
        cloud.homes = [{ controllerId: HOME, name: 'Lake House' }]
        network.pair.mockImplementation(async (_link, input) => {
            await grant(input.keyStore, input.controllerId)
        })

        render(<SetupPage />)

        fireEvent.click(
            await screen.findByRole('button', { name: 'Pair with Lake House' })
        )
        await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'))
        expect(screen.queryByText('Waiting for approval')).toBeNull()
        expect(linkedTo()).toEqual([HOME])
        expect(network.pair.mock.calls[0]?.[1].controllerId).toBe(HOME)
    })

    it('fills only one button however many ways in there are', async () => {
        cloud.homes = [
            { controllerId: `nemu_${'c'.repeat(32)}`, name: 'Cabin' },
            { controllerId: `nemu_${'d'.repeat(32)}`, name: 'Boathouse' },
        ]
        inviteToLakeHouse()
        cloud.onYourNetwork.mockResolvedValue([
            { controllerId: GARAGE, name: 'Garage Controller' },
        ])

        render(<SetupPage />)
        await screen.findByRole('button', { name: 'Set up Garage Controller' })

        const filled = () =>
            screen
                .getAllByRole('button')
                .filter((button) => button.dataset.variant === 'default')
                .map((button) => button.textContent)
        expect(filled()).toEqual(['Pair with Cabin'])
    })

    describe('with a claim link', () => {
        it('claims the Controller the link names over a Local link', async () => {
            openClaimLink(HOME)

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', { name: 'Set up Controller' })
            )

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith('/')
            )
            expect(linkedTo()).toEqual([HOME])
            expect(network.pair.mock.calls[0]?.[1].controllerId).toBe(HOME)
            expect(cloud.onYourNetwork).not.toHaveBeenCalled()
        })

        it('shows the new Recovery Key once before it opens the Home', async () => {
            openClaimLink(HOME)
            const recoveryKey = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)
            network.pair.mockImplementation(async (_link, input) => {
                await grant(input.keyStore, input.controllerId)
                input.onRecoveryKey?.(recoveryKey)
            })

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', { name: 'Set up Controller' })
            )

            expect(await screen.findByText(recoveryKey)).toBeInTheDocument()
            expect(
                screen.getByText(/Store it apart from your backups/)
            ).toBeInTheDocument()
            expect(router.replace).not.toHaveBeenCalledWith('/')

            fireEvent.click(
                screen.getByRole('button', {
                    name: 'I’ve stored my Recovery Key',
                })
            )
            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith('/')
            )
            expect(screen.queryByText(recoveryKey)).not.toBeInTheDocument()
        })

        it('refuses a claim from a browser that is not on the Home network', async () => {
            openClaimLink(HOME)
            linksRefused('network_error')

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', { name: 'Set up Controller' })
            )

            expect(
                await screen.findByText(/Pair at home: join this Home’s Wi-Fi/)
            ).toBeInTheDocument()
            expect(network.pair).not.toHaveBeenCalled()
            expect(router.replace).not.toHaveBeenCalledWith('/')
        })

        it('refuses a Controller whose answer has the wrong identity', async () => {
            openClaimLink(HOME)
            linksRefused('controller_id_mismatch')

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', { name: 'Set up Controller' })
            )

            expect(
                await screen.findByText(/This isn’t your Home’s Controller/)
            ).toBeInTheDocument()
            expect(network.pair).not.toHaveBeenCalled()
        })

        it('says to finish install first when Nemu’s servers do not know the Controller yet', async () => {
            openClaimLink(HOME)
            linksRefused('controller_unregistered')

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', { name: 'Set up Controller' })
            )

            expect(
                await screen.findByText(/Finish install first/)
            ).toBeInTheDocument()
            expect(
                screen.getByRole('button', { name: 'Try again' })
            ).toBeInTheDocument()
        })

        it('says to restart the Controller when the Claim window has closed', async () => {
            openClaimLink(HOME)
            refuse('claim_window_closed')

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', { name: 'Set up Controller' })
            )

            expect(
                await screen.findByText(
                    /Unplug the Controller, wait ten seconds, plug it in again/
                )
            ).toBeInTheDocument()
        })

        it('restores a Home onto the Controller instead of claiming it', async () => {
            openClaimLink(HOME)
            network.restore.mockResolvedValue({ state: 'restored' })

            render(<SetupPage />)
            fireEvent.click(
                await screen.findByRole('button', {
                    name: 'Restore a Home instead',
                })
            )
            fireEvent.change(screen.getByLabelText('Backup file'), {
                target: { files: [backupFile(GARAGE)] },
            })
            fireEvent.change(await screen.findByLabelText('Recovery Key'), {
                target: { value: 'KEY0-KEY0' },
            })
            fireEvent.click(
                screen.getByRole('checkbox', { name: /turned off/ })
            )
            fireEvent.click(
                screen.getByRole('button', { name: 'Restore this Home' })
            )

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith('/')
            )
            const input = network.restore.mock.calls[0]?.[0]
            expect(input?.controllerId).toBe(HOME)
            expect(input?.previousControllerRetired).toBe(true)
            expect(input?.key).toEqual({ recoveryKey: 'KEY0-KEY0' })
            await input?.openLink(HOME)
            expect(linkedTo()).toEqual([HOME])
            await input?.openLink(GARAGE)
            expect(linkedTo()).toEqual([HOME, GARAGE])
            expect(getRememberedControllerId()).toBe(GARAGE)
            expect(network.pair).not.toHaveBeenCalled()
        })

        it('ignores a claim link that names no Controller', async () => {
            openClaimLink('https://192.168.1.50:6368')

            render(<SetupPage />)

            expect(
                await screen.findByText(
                    /This claim link doesn’t name a Nemu Controller/
                )
            ).toBeInTheDocument()
            expect(
                screen.queryByRole('button', { name: 'Set up Controller' })
            ).not.toBeInTheDocument()
            expect(network.open).not.toHaveBeenCalled()
        })
    })

    describe('without a claim link', () => {
        it('lists the Controllers on this network waiting to be set up, and sets up the one picked', async () => {
            cloud.onYourNetwork.mockResolvedValue([
                { controllerId: GARAGE, name: 'Garage Controller' },
                { controllerId: HOME, name: 'Lake House' },
            ])
            cloud.homes = [{ controllerId: HOME, name: 'Lake House' }]

            render(<SetupPage />)

            expect(
                await screen.findByText('Garage Controller')
            ).toBeInTheDocument()
            expect(cloud.onYourNetwork).toHaveBeenCalledWith({
                siteUrl: 'https://convex.site.test',
                token: 'clerk-token/convex',
            })
            fireEvent.click(
                screen.getByRole('button', { name: 'Set up Lake House' })
            )

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith('/')
            )
            expect(linkedTo()).toEqual([HOME])
        })

        it('says when no Controller on this network is waiting to be set up', async () => {
            cloud.homes = []
            cloud.onYourNetwork.mockResolvedValue([])

            render(<SetupPage />)

            expect(
                await screen.findByText(
                    /No Controller on this network is waiting to be set up/
                )
            ).toBeInTheDocument()
            expect(
                screen.queryByRole('button', { name: /^Set up / })
            ).not.toBeInTheDocument()
            fireEvent.click(screen.getByRole('button', { name: 'Look again' }))
            await waitFor(() =>
                expect(cloud.onYourNetwork).toHaveBeenCalledTimes(2)
            )
        })

        it('says when the list could not be fetched, and looks again', async () => {
            cloud.onYourNetwork.mockRejectedValueOnce(
                new ApiError('network_error', 'down')
            )
            cloud.onYourNetwork.mockResolvedValueOnce([
                { controllerId: GARAGE, name: 'Garage Controller' },
            ])

            render(<SetupPage />)

            expect(
                await screen.findByText(
                    /Couldn’t check for Controllers on this network/
                )
            ).toBeInTheDocument()
            fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
            expect(
                await screen.findByRole('button', {
                    name: 'Set up Garage Controller',
                })
            ).toBeInTheDocument()
        })
    })
})

describe('A browser already paired with the Home it remembers', () => {
    beforeEach(() => {
        keys.paired = [HOME]
        localStorage.setItem('nemu.controller.id', HOME)
    })

    it('finishes pairing when Nemu’s servers don’t list the Home yet', async () => {
        cloud.homes = []

        render(<SetupPage />)

        expect(
            await screen.findByRole('button', { name: 'Finish pairing' })
        ).toBeInTheDocument()
    })

    it('pairs another Home when Nemu’s servers already list this one', async () => {
        render(<SetupPage />)

        await waitFor(() => expect(cloud.onYourNetwork).toHaveBeenCalled())
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(
            screen.queryByRole('button', { name: 'Finish pairing' })
        ).not.toBeInTheDocument()
        expect(
            screen.queryByRole('button', { name: 'Pair with Lake House' })
        ).not.toBeInTheDocument()
    })

    it('links back to the Home it has open', async () => {
        render(<SetupPage />)

        expect(
            await screen.findByRole('link', { name: 'Back to Lake House' })
        ).toHaveAttribute('href', '/')
    })

    it('links back to the Home it has open before Nemu’s servers list it, while the Account has others', async () => {
        cloud.homes = [
            { controllerId: `nemu_${'c'.repeat(32)}`, name: 'Cabin' },
        ]

        render(<SetupPage />)

        expect(
            await screen.findByRole('link', { name: 'Back to your Home' })
        ).toHaveAttribute('href', '/')
    })

    it('offers no way back while Nemu’s servers list none of the Account’s Homes, which would only send it here again', async () => {
        cloud.homes = []

        render(<SetupPage />)

        await screen.findByRole('button', { name: 'Finish pairing' })
        expect(
            screen.queryByRole('link', { name: /^Back to/ })
        ).not.toBeInTheDocument()
    })

    it('offers no way back to a Home it has no keys for', async () => {
        keys.paired = []

        render(<SetupPage />)

        await waitFor(() => expect(cloud.onYourNetwork).toHaveBeenCalled())
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(
            screen.queryByRole('link', { name: /^Back to/ })
        ).not.toBeInTheDocument()
    })
})
