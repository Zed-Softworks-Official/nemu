jest.mock('expo-secure-store', () => {
    const items = new Map()
    return {
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => {
            items.set(key, value)
        },
        deleteItemAsync: async (key) => {
            items.delete(key)
        },
        __reset: () => items.clear(),
    }
})

jest.mock('expo-notifications', () => ({
    setNotificationHandler: () => {},
    useLastNotificationResponse: () => null,
}))

jest.mock(
    'lucide-react-native',
    () =>
        new Proxy(
            {},
            { get: (_, name) => (name === '__esModule' ? true : () => null) }
        )
)

jest.mock('~/components/native-toggle', () =>
    jest.requireActual('~/components/native-toggle.tsx')
)

jest.mock('~/components/native-slider', () =>
    jest.requireActual('~/components/native-slider.tsx')
)

jest.mock('~/components/native-picker', () =>
    jest.requireActual('~/components/native-picker.tsx')
)

jest.mock('~/components/native-time-field', () =>
    jest.requireActual('~/components/native-time-field.tsx')
)
