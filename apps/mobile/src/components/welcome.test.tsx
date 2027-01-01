import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'

import Welcome from '../app/welcome'

const mockStartHostedAuth = jest.fn()
jest.mock('@clerk/expo/hosted-auth', () => ({
    useHostedAuth: () => ({ startHostedAuth: mockStartHostedAuth }),
}))

const press = (name: string) =>
    fireEvent.press(screen.getByRole('button', { name }))

describe('Welcome', () => {
    beforeEach(() => {
        mockStartHostedAuth.mockReset()
        jest.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => jest.restoreAllMocks())

    it.each([
        ['Sign in', 'Couldn’t sign in'],
        ['Sign up', 'Couldn’t sign up'],
    ])('%s says why it failed, and clears that on the next try', async (name, title) => {
        mockStartHostedAuth.mockRejectedValueOnce(
            new Error('The network request failed.')
        )
        await render(<Welcome />)

        await press(name)
        await screen.findByText(title)
        expect(screen.getByText('The network request failed.')).toBeTruthy()

        mockStartHostedAuth.mockResolvedValueOnce({
            createdSessionId: 'sess_1',
            authSessionResult: { type: 'success' },
        })
        await press(name)
        await waitFor(() => expect(screen.queryByText(title)).toBeNull())
    })

    it('says nothing failed when the person closes the sign-in page', async () => {
        mockStartHostedAuth.mockResolvedValueOnce({
            createdSessionId: null,
            authSessionResult: { type: 'cancel' },
        })
        await render(<Welcome />)

        await press('Sign in')

        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
        )
        expect(screen.queryByText('Couldn’t sign in')).toBeNull()
    })

    it('says so when sign-in is not ready yet', async () => {
        mockStartHostedAuth.mockResolvedValueOnce({
            createdSessionId: null,
            authSessionResult: null,
        })
        await render(<Welcome />)

        await press('Sign in')

        await screen.findByText('Couldn’t sign in')
    })

    it('shows which one is running and disables both', async () => {
        let finish: (result: unknown) => void = () => {}
        mockStartHostedAuth.mockReturnValueOnce(
            new Promise((resolve) => {
                finish = resolve
            })
        )
        await render(<Welcome />)

        await press('Sign in')

        const running = await screen.findByRole('button', {
            name: 'Signing in…',
        })
        expect(running.props.accessibilityState).toMatchObject({
            busy: true,
            disabled: true,
        })
        expect(
            screen.getByRole('button', { name: 'Sign up' }).props
                .accessibilityState
        ).toMatchObject({ busy: false, disabled: true })

        await act(async () =>
            finish({
                createdSessionId: null,
                authSessionResult: { type: 'cancel' },
            })
        )
        await screen.findByRole('button', { name: 'Sign in' })
    })
})
