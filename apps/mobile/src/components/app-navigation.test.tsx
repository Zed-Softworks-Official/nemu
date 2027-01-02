import { useNavigation } from 'expo-router'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
} from 'expo-router/testing-library'
import { Pressable, Text } from 'react-native'

import { ScreenHeader } from '~/components/screen-header'

jest.mock('react-native-drawer-layout', () => {
    const { createContext } = require('react')
    const { View } = require('react-native')
    return {
        Drawer: ({
            children,
            renderDrawerContent,
        }: {
            children: React.ReactNode
            renderDrawerContent: () => React.ReactNode
        }) => (
            <View>
                {renderDrawerContent()}
                {children}
            </View>
        ),
        DrawerProgressContext: createContext(undefined),
        useDrawerProgress: () => ({ value: 0 }),
    }
})

jest.mock('~/components/home-control', () => ({
    HomeControlProvider: ({ children }: { children: React.ReactNode }) =>
        children,
}))
jest.mock('@nemu/controller', () => ({
    useControllerFeature: () => true,
}))
jest.mock('~/components/home-switcher', () => ({
    HomeSwitcher: () => null,
}))
jest.mock('~/components/controller-network', () => ({
    ControllerNetworkProvider: ({ children }: { children: React.ReactNode }) =>
        children,
}))
jest.mock('~/components/updating-page', () => ({
    UpdatingGate: ({ children }: { children: React.ReactNode }) => children,
}))

function stub(title: string) {
    return () => <ScreenHeader title={title} />
}

function tabRoot(title: string) {
    return function TabRoot() {
        const navigation = useNavigation()
        return (
            <>
                <Text>{title}</Text>
                <Pressable
                    accessibilityLabel={`Show Devices from ${title}`}
                    accessibilityRole="button"
                    onPress={() =>
                        navigation.dispatch({
                            type: 'JUMP_TO',
                            payload: { name: '(devices)' },
                        })
                    }
                />
            </>
        )
    }
}

const app = {
    '(app)/_layout': require('../app/(app)/_layout'),
    '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
    '(app)/(tabs)/(home,devices,energy)/_layout': require('../app/(app)/(tabs)/(home,devices,energy)/_layout'),
    '(app)/(tabs)/(home)/index': tabRoot('Home tab'),
    '(app)/(tabs)/(devices)/devices': tabRoot('Devices tab'),
    '(app)/(tabs)/(energy)/energy': tabRoot('Energy tab'),
    '(app)/(tabs)/(home,devices,energy)/rooms': stub('Rooms screen'),
    '(app)/(tabs)/(home,devices,energy)/automations':
        stub('Automations screen'),
    '(app)/(tabs)/(home,devices,energy)/account': stub('Account screen'),
    '(app)/(tabs)/(home,devices,energy)/settings': stub('Settings screen'),
    '(app)/(tabs)/(home,devices,energy)/system': stub('System screen'),
    '(app)/(tabs)/(home,devices,energy)/plan': stub('Plan screen'),
}

async function openFromDrawer(label: string) {
    await act(async () => {
        fireEvent.press(
            screen.getByRole('button', { name: new RegExp(`^${label} `) })
        )
    })
}

describe('Signed-in navigation', () => {
    it.each([
        ['Rooms', 'rooms'],
        ['Automations', 'automations'],
        ['Settings', 'settings'],
        ['Account', 'account'],
        ['System', 'system'],
        ['Plan', 'plan'],
    ])('opens %s inside the active tab, so the tab bar stays', async (label, route) => {
        await renderRouter(app, { initialUrl: '/energy' })
        expect(screen).toHaveSegments(['(app)', '(tabs)', '(energy)', 'energy'])

        await openFromDrawer(label)

        expect(screen).toHaveSegments(['(app)', '(tabs)', '(energy)', route])
        expect(screen.getByText(`${label} screen`)).toBeTruthy()
    })

    it('returns to Energy when going back from Rooms opened on Energy', async () => {
        await renderRouter(app, { initialUrl: '/energy' })
        await openFromDrawer('Rooms')

        await act(async () => {
            fireEvent.press(screen.getByRole('button', { name: 'Go back' }))
        })

        expect(screen).toHaveSegments(['(app)', '(tabs)', '(energy)', 'energy'])
        expect(screen.getByText('Energy tab')).toBeTruthy()
    })

    it('does not stack Rooms twice when it is opened again', async () => {
        await renderRouter(app, { initialUrl: '/energy' })
        await openFromDrawer('Rooms')
        await openFromDrawer('Rooms')

        await act(async () => {
            fireEvent.press(screen.getByRole('button', { name: 'Go back' }))
        })

        expect(screen).toHaveSegments(['(app)', '(tabs)', '(energy)', 'energy'])
    })

    it('keeps each tab its own stack when switching tabs', async () => {
        await renderRouter(app, { initialUrl: '/devices' })
        await openFromDrawer('Settings')
        expect(screen).toHaveSegments([
            '(app)',
            '(tabs)',
            '(devices)',
            'settings',
        ])

        await openFromDrawer('Home')
        expect(screen).toHaveSegments(['(app)', '(tabs)', '(home)'])

        await act(async () => {
            fireEvent.press(
                screen.getByRole('button', {
                    name: 'Show Devices from Home tab',
                })
            )
        })
        expect(screen).toHaveSegments([
            '(app)',
            '(tabs)',
            '(devices)',
            'settings',
        ])
    })

    it.each([
        ['/rooms', 'Rooms screen'],
        ['/account', 'Account screen'],
        ['/settings', 'Settings screen'],
    ])('resolves the deep link %s inside a tab', async (url, title) => {
        const rendered = await renderRouter(app, { initialUrl: url })

        expect(screen.getByText(title)).toBeTruthy()
        expect(rendered.getSegments().slice(0, 2)).toEqual(['(app)', '(tabs)'])
    })
})
