import { FakeController } from '@nemu/controller/testing'
import { fireEvent, render, screen } from '@testing-library/react-native'
import { Text } from 'react-native'

import {
    HomeSessionProvider,
    type MobileHome,
    useHomeSession,
} from '~/components/home-session'
import { HomeSwitcher } from '~/components/home-switcher'
import { pairedServices } from '~/test/home-session-services'

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }
const CITY: MobileHome = { controllerId: 'city', name: 'City Flat' }

function Session(props: { onChoose: () => void }) {
    const { route, activeHome } = useHomeSession()
    if (route === 'select-home') return <Text>Choose a Home</Text>
    if (route !== 'app') return <Text>Loading Homes</Text>
    return (
        <>
            <Text>Controlling {activeHome?.name}</Text>
            <HomeSwitcher onChoose={props.onChoose} />
        </>
    )
}

async function setup() {
    const lake = new FakeController({ controllerId: 'lake' })
    const city = new FakeController({ controllerId: 'city' })
    const { services } = await pairedServices(lake, {
        paired: [
            [lake, 'phone'],
            [city, 'city-phone'],
        ],
    })
    const onChoose = jest.fn()
    await render(
        <HomeSessionProvider homes={[LAKE, CITY]} services={services}>
            <Session onChoose={onChoose} />
        </HomeSessionProvider>
    )
    await screen.findByText('Controlling Lake House')
    return { onChoose }
}

async function openSwitcher() {
    await fireEvent.press(
        screen.getByRole('button', { name: 'Home: Lake House. Switch Home' })
    )
}

describe('Home switcher in the menu', () => {
    it('lists the Account’s Homes with the active one selected', async () => {
        await setup()

        expect(screen.queryByRole('button', { name: 'City Flat' })).toBeNull()
        await openSwitcher()

        expect(
            screen.getByRole('button', { name: 'Lake House' }).props
                .accessibilityState
        ).toMatchObject({ selected: true })
        expect(
            screen.getByRole('button', { name: 'City Flat' }).props
                .accessibilityState
        ).toMatchObject({ selected: false })
    })

    it('switches to the Home chosen and closes', async () => {
        const { onChoose } = await setup()

        await openSwitcher()
        await fireEvent.press(screen.getByRole('button', { name: 'City Flat' }))

        await screen.findByText('Controlling City Flat')
        expect(onChoose).toHaveBeenCalled()
    })

    it('adds a Home from Home selection', async () => {
        await setup()

        await openSwitcher()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Add a Home' })
        )

        await screen.findByText('Choose a Home')
    })
})
