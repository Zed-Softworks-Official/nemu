import { act, render, screen } from '@testing-library/react-native'
import { AppState, type AppStateStatus } from 'react-native'

import HomeScreen from '~/app/(app)/(tabs)/(home)/index'

jest.mock('~/components/control-surface', () => ({ RoomsView: () => null }))
jest.mock('~/components/drawer-menu-button', () => ({
    DrawerMenuButton: () => null,
}))
jest.mock('~/components/home-session', () => ({
    useHomeSession: () => ({ activeHome: { name: 'Lake House' } }),
}))

const appStateListeners = new Set<(state: AppStateStatus) => void>()

beforeEach(() => {
    appStateListeners.clear()
    jest.spyOn(AppState, 'addEventListener').mockImplementation(
        (_event, listener) => {
            appStateListeners.add(listener)
            return {
                remove: () => appStateListeners.delete(listener),
            } as unknown as ReturnType<typeof AppState.addEventListener>
        }
    )
    jest.useFakeTimers()
    jest.setSystemTime(new Date(2027, 0, 1, 23, 59, 0))
})

afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
})

describe("Today's date on the Home screen", () => {
    it('changes at each midnight while the app is open', async () => {
        await render(<HomeScreen />)
        expect(screen.getByText('Friday, January 1')).toBeOnTheScreen()

        await act(() => jest.advanceTimersByTime(2 * 60_000))
        expect(screen.getByText('Saturday, January 2')).toBeOnTheScreen()

        await act(() => jest.advanceTimersByTime(24 * 60 * 60_000))
        expect(screen.getByText('Sunday, January 3')).toBeOnTheScreen()
    })

    it('is right when the app returns from the background on a later day', async () => {
        await render(<HomeScreen />)

        jest.setSystemTime(new Date(2027, 0, 5, 8, 0, 0))
        await act(() => {
            for (const listener of [...appStateListeners]) listener('active')
        })

        expect(screen.getByText('Tuesday, January 5')).toBeOnTheScreen()
    })
})
