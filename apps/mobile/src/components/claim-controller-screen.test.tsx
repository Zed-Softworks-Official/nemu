import { act, fireEvent, render, screen } from '@testing-library/react-native'

import { ClaimControllerScreen } from '~/components/claim-controller-screen'
import type { FoundControllers, LanController } from '~/components/home-session'

type Answer = (found: FoundControllers) => void

const browses: Answer[] = []
const mockFindControllers = jest.fn(
    () =>
        new Promise<FoundControllers>((resolve) => {
            browses.push(resolve)
        })
)

jest.mock('~/components/home-session', () => ({
    useHomeSession: () => ({
        findControllers: mockFindControllers,
        joinHome: () => {},
    }),
}))

const LOOKING = 'Looking for Controllers on the Home network…'
const CONNECTING: LanController = {
    kind: 'connecting',
    name: 'Lake House',
    host: '192.168.1.20',
}
const REGISTERED: LanController = {
    kind: 'registered',
    controllerId: `nemu_${'a'.repeat(32)}`,
    name: 'Lake House',
    host: '192.168.1.20',
    typed: false,
    claimable: true,
}

async function answer(controllers: LanController[]) {
    const resolve = browses.shift()
    if (!resolve) throw new Error('no browse is waiting')
    await act(async () => resolve({ controllers, unanswered: [] }))
}

beforeEach(() => {
    jest.useFakeTimers()
    browses.length = 0
    mockFindControllers.mockClear()
})

afterEach(() => {
    jest.useRealTimers()
})

it('keeps the Controllers it found on screen while it checks a connecting one again', async () => {
    await render(<ClaimControllerScreen onBack={() => {}} />)
    await answer([CONNECTING])
    expect(screen.getByText('Still connecting to Nemu’s servers…')).toBeTruthy()

    await act(async () => jest.advanceTimersByTime(3_000))
    expect(mockFindControllers).toHaveBeenCalledTimes(2)

    expect(screen.queryByText(LOOKING)).toBeNull()
    expect(screen.getByText('Lake House')).toBeTruthy()
    expect(screen.getByText('Still connecting to Nemu’s servers…')).toBeTruthy()

    await answer([REGISTERED])
    expect(screen.getByText('Ready to set up')).toBeTruthy()
})

it('shows it is searching when the person asks to search again', async () => {
    await render(<ClaimControllerScreen onBack={() => {}} />)
    await answer([])
    expect(screen.getByText('No Controllers found')).toBeTruthy()

    await fireEvent.press(screen.getByRole('button', { name: 'Look again' }))

    expect(screen.getByText(LOOKING)).toBeTruthy()
    await answer([REGISTERED])
    expect(screen.getByText('Ready to set up')).toBeTruthy()
})

it('tells screen readers too how to reopen a closed Claim window', async () => {
    await render(<ClaimControllerScreen onBack={() => {}} />)
    await answer([{ ...REGISTERED, claimable: false }])

    expect(
        screen.getByRole('button', {
            name: /^Lake House\. .*unplug it, wait ten seconds, plug it in again/,
        })
    ).toBeTruthy()
})
