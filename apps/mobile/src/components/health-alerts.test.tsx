import { FakeController } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import { fireEvent } from '@testing-library/react-native'
import { act, renderRouter, screen } from 'expo-router/testing-library'
import { type ReactNode, useState } from 'react'
import { AppState, Linking, Text } from 'react-native'

import {
    type HealthAlertRegistration,
    HealthAlertsProvider,
    HealthAlertTaps,
    StopAlertsOnceUnpaired,
} from '~/components/health-alerts'
import {
    HomeSessionProvider,
    type MobileHome,
    useHomeSession,
} from '~/components/home-session'
import { MembershipRoleProvider } from '~/components/membership-role'
import { pairedServices } from '~/test/home-session-services'
import { pass } from '~/test/updates-app'
import { HealthAlertSettings } from './health-alert-settings'

type Tap = {
    notification: {
        request: {
            identifier: string
            content: { data: Record<string, unknown> }
        }
    }
}

const mockPhone = {
    allowed: false,
    allowsWhenAsked: true,
    asked: 0,
    projectId: 'project' as string | null,
    token: 'ExponentPushToken[phone]',
    tap: null as Tap | null,
    onTap: (_tap: Tap | null) => {},
}

jest.mock('expo-constants', () => {
    const actual = jest.requireActual('expo-constants')
    return {
        ...actual,
        __esModule: true,
        default: Object.create(actual.default, {
            easConfig: {
                get: () =>
                    mockPhone.projectId
                        ? { projectId: mockPhone.projectId }
                        : null,
            },
        }),
    }
})

jest.mock('expo-notifications', () => {
    const { useEffect, useState } = require('react')
    return {
        AndroidImportance: { HIGH: 4 },
        setNotificationHandler: () => {},
        setNotificationChannelAsync: async () => null,
        getPermissionsAsync: async () => ({ granted: mockPhone.allowed }),
        requestPermissionsAsync: async () => {
            mockPhone.asked += 1
            mockPhone.allowed ||= mockPhone.allowsWhenAsked
            return { granted: mockPhone.allowed }
        },
        getExpoPushTokenAsync: async () => ({ data: mockPhone.token }),
        useLastNotificationResponse: () => {
            const [tap, setTap] = useState(mockPhone.tap)
            useEffect(() => {
                mockPhone.onTap = setTap
            }, [])
            return tap
        },
        clearLastNotificationResponse: () => {
            mockPhone.tap = null
            mockPhone.onTap(null)
        },
    }
})

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }
const CITY: MobileHome = { controllerId: 'city', name: 'City Flat' }
const TOGGLE = 'Notify this phone'
const BLOCKED = 'Notifications are off for Nemu'

type Cloud = {
    rows: HealthAlertRegistration[]
    covered: Record<string, boolean>
    tokens: string[]
    failing: boolean
    online: boolean
}

const registration = (
    controllerId: string,
    accessClientId = 'phone'
): HealthAlertRegistration => ({
    registrationId: `${controllerId}-${accessClientId}`,
    controllerId,
    accessClientId,
})

function FakeCloud({
    cloud,
    accessClientKeyStore,
    children,
}: {
    cloud: Cloud
    accessClientKeyStore: Parameters<
        typeof HealthAlertsProvider
    >[0]['accessClientKeyStore']
    children: ReactNode
}) {
    const [rows, setRows] = useState(cloud.rows)
    const [api] = useState(() => {
        const save = (next: HealthAlertRegistration[]) => {
            if (cloud.failing) throw new Error('Network Error')
            cloud.rows = next
            setRows(next)
        }
        const others = (controllerId: string, accessClientId: string) =>
            cloud.rows.filter(
                (row) =>
                    row.controllerId !== controllerId ||
                    row.accessClientId !== accessClientId
            )
        return {
            register: async (phone: {
                controllerId: string
                accessClientId: string
                expoPushToken: string
            }) => {
                save([
                    ...others(phone.controllerId, phone.accessClientId),
                    registration(phone.controllerId, phone.accessClientId),
                ])
                cloud.tokens.push(phone.expoPushToken)
            },
            unregister: async (phone: {
                controllerId: string
                accessClientId: string
            }) => save(others(phone.controllerId, phone.accessClientId)),
        }
    })
    return (
        <HealthAlertsProvider
            accessClientKeyStore={accessClientKeyStore}
            cloud={{
                registrations: cloud.online ? rows : undefined,
                covered: cloud.covered,
                ...api,
            }}
        >
            {children}
        </HealthAlertsProvider>
    )
}

function HomeName() {
    const { activeHome, clearPairing } = useHomeSession()
    return (
        <Text onPress={() => clearPairing()}>Home is {activeHome?.name}</Text>
    )
}

function controllerOf(home: MobileHome, role: SessionRole) {
    return new FakeController({
        controllerId: home.controllerId,
        name: home.name,
        lanReachable: true,
        acceptedAccessClients: ['phone'],
        role,
    })
}

async function openApp(
    options: Partial<Cloud> & {
        role?: SessionRole
        homes?: MobileHome[]
        url?: string
    } = {}
) {
    const { role = 'owner', homes = [LAKE], url = '/settings' } = options
    const cloud: Cloud = {
        rows: [],
        covered: { lake: true },
        tokens: [],
        failing: false,
        online: true,
        ...options,
    }
    const lake = controllerOf(LAKE, role)
    const { services, keyStore } = await pairedServices(lake, {
        paired: homes.map((home) => [
            home === LAKE ? lake : controllerOf(home, role),
            'phone',
        ]),
    })
    const { Slot } = require('expo-router')
    await renderRouter(
        {
            _layout: () => (
                <FakeCloud accessClientKeyStore={keyStore} cloud={cloud}>
                    <HomeSessionProvider homes={homes} services={services}>
                        <StopAlertsOnceUnpaired />
                        <HomeName />
                        <Slot />
                        <HealthAlertTaps />
                    </HomeSessionProvider>
                </FakeCloud>
            ),
            '(app)/(tabs)/(home)/index': () => <Text>Home screen</Text>,
            '(app)/(tabs)/(energy)/energy': () => <Text>Energy screen</Text>,
            '(app)/(tabs)/(home,devices,energy)/system': () => (
                <Text>System screen</Text>
            ),
            '(app)/(tabs)/(home,devices,energy)/settings': () => (
                <MembershipRoleProvider>
                    <HealthAlertSettings />
                </MembershipRoleProvider>
            ),
        },
        { initialUrl: url }
    )
    await settle()
    return cloud
}

const settle = () => pass(20)

async function flip(on: boolean) {
    await act(async () => {
        fireEvent(screen.getByLabelText(TOGGLE), 'valueChange', on)
    })
    await settle()
}

function alertFor(registrationId: string): Tap {
    return {
        notification: {
            request: {
                identifier: 'alert-1',
                content: { data: { registrationId } },
            },
        },
    }
}

async function tap(registrationId: string) {
    await act(async () => {
        mockPhone.tap = alertFor(registrationId)
        mockPhone.onTap(mockPhone.tap)
    })
    await settle()
}

const isOn = () => screen.getByLabelText(TOGGLE).props.value
const isDisabled = () => screen.getByLabelText(TOGGLE).props.disabled

beforeEach(() => {
    Object.assign(mockPhone, {
        allowed: false,
        allowsWhenAsked: true,
        asked: 0,
        projectId: 'project',
        token: 'ExponentPushToken[phone]',
        tap: null,
        onTap: () => {},
    })
})

afterEach(() => {
    jest.restoreAllMocks()
})

describe('Controller health alerts in Settings', () => {
    it('are off until an Owner turns them on and the phone allows them', async () => {
        const cloud = await openApp()
        expect(isOn()).toBe(false)
        expect(mockPhone.asked).toBe(0)

        await flip(true)

        expect(mockPhone.asked).toBe(1)
        expect(isOn()).toBe(true)
        expect(cloud.rows).toEqual([registration('lake')])
        expect(cloud.tokens).toEqual(['ExponentPushToken[phone]'])

        await flip(false)
        expect(isOn()).toBe(false)
        expect(cloud.rows).toEqual([])
    })

    it('stay off when the phone refuses, and point to its settings', async () => {
        mockPhone.allowsWhenAsked = false
        const openSettings = jest
            .spyOn(Linking, 'openSettings')
            .mockResolvedValue()
        const cloud = await openApp()

        await flip(true)

        expect(isOn()).toBe(false)
        expect(cloud.rows).toEqual([])
        expect(screen.getByText(BLOCKED)).toBeTruthy()
        fireEvent.press(screen.getByText('Open settings'))
        expect(openSettings).toHaveBeenCalledTimes(1)
    })

    it('show as off while the phone blocks them, and on again once it allows them', async () => {
        const listeners: Array<(state: 'active') => void> = []
        jest.spyOn(AppState, 'addEventListener').mockImplementation(
            (_type, listener) => {
                listeners.push(listener as (state: 'active') => void)
                return { remove: () => {} } as ReturnType<
                    typeof AppState.addEventListener
                >
            }
        )
        await openApp({ rows: [registration('lake')] })
        expect(isOn()).toBe(false)
        expect(screen.getByText(BLOCKED)).toBeTruthy()

        mockPhone.allowed = true
        await act(async () => {
            for (const listener of listeners) listener('active')
        })
        await settle()

        expect(isOn()).toBe(true)
        expect(screen.queryByText(BLOCKED)).toBeNull()
    })

    it('say when they could not be turned on, and try again', async () => {
        const cloud = await openApp({ failing: true })
        await flip(true)
        expect(isOn()).toBe(false)
        expect(screen.getByText('Couldn’t turn on health alerts')).toBeTruthy()
        expect(
            screen.getByText('Check that this phone is online.')
        ).toBeTruthy()

        cloud.failing = false
        await act(async () => {
            fireEvent.press(screen.getByText('Try again'))
        })
        await settle()

        expect(isOn()).toBe(true)
        expect(screen.queryByText('Couldn’t turn on health alerts')).toBeNull()
    })

    it('say when this version of Nemu can’t get notifications', async () => {
        mockPhone.projectId = null
        await openApp()
        await flip(true)
        expect(
            screen.getByText(
                'This version of Nemu can’t receive notifications.'
            )
        ).toBeTruthy()
    })

    it('can’t be changed while the choice is unknown', async () => {
        await openApp({ online: false })
        expect(isDisabled()).toBe(true)
        expect(
            screen.getByText('Turning alerts on or off needs the Internet.')
        ).toBeTruthy()
    })

    it('are off and explained while the Home has no Plan, and keep the choice', async () => {
        mockPhone.allowed = true
        const cloud = await openApp({
            rows: [registration('lake')],
            covered: { lake: false },
        })
        expect(isOn()).toBe(false)
        expect(isDisabled()).toBe(true)
        const explanation = screen.getByText(
            /^Alerts on a phone need a .+ Plan\./
        )
        expect(explanation.props.children).not.toMatch(
            /\$|price|subscribe|upgrade|buy|http/i
        )
        expect(cloud.rows).toEqual([registration('lake')])
    })

    it('say nothing about a Plan until it is known that there is none', async () => {
        await openApp({ covered: {} })
        expect(isDisabled()).toBe(false)
        expect(screen.queryByText(/ Plan\./)).toBeNull()
    })

    it('ignore the Owner’s other phones', async () => {
        mockPhone.allowed = true
        const cloud = await openApp({ rows: [registration('lake', 'tablet')] })
        expect(isOn()).toBe(false)
        expect(cloud.tokens).toEqual([])
    })

    it('are not offered to a Member', async () => {
        await openApp({ role: 'member' })
        expect(screen.queryByLabelText(TOGGLE)).toBeNull()
    })
})

describe('A phone with health alerts on', () => {
    it('sends its current push token when the app starts', async () => {
        mockPhone.allowed = true
        mockPhone.token = 'ExponentPushToken[renewed]'
        const cloud = await openApp({
            rows: [registration('lake'), registration('city', 'tablet')],
            homes: [LAKE, CITY],
        })
        expect(cloud.tokens).toEqual(['ExponentPushToken[renewed]'])
    })

    it('sends its push token again when the app is opened after that failed', async () => {
        mockPhone.allowed = true
        const change = jest.spyOn(AppState, 'addEventListener')
        const cloud = await openApp({
            rows: [registration('lake')],
            failing: true,
        })
        expect(cloud.tokens).toEqual([])

        cloud.failing = false
        const reopen = () =>
            act(async () => {
                for (const [, listener] of change.mock.calls) listener('active')
            })
        await reopen()
        await settle()
        await reopen()
        await settle()
        expect(cloud.tokens).toEqual(['ExponentPushToken[phone]'])
    })

    it('stops them once it is no longer paired with the Home', async () => {
        mockPhone.allowed = true
        const cloud = await openApp({ rows: [registration('lake')] })
        await act(async () => {
            fireEvent.press(screen.getByText('Home is Lake House'))
        })
        await settle()
        expect(cloud.rows).toEqual([])
    })
})

describe('Tapping a health alert', () => {
    it('opens System in the current tab, once', async () => {
        await openApp({ rows: [registration('lake')], url: '/energy' })
        await tap('lake-phone')

        expect(screen.getByText('System screen')).toBeTruthy()
        expect(screen).toHaveSegments(['(app)', '(tabs)', '(energy)', 'system'])
        expect(mockPhone.tap).toBeNull()
    })

    it('opens System when the tap started the app', async () => {
        mockPhone.tap = alertFor('lake-phone')
        await openApp({ rows: [registration('lake')], url: '/' })
        expect(screen.getByText('System screen')).toBeTruthy()
    })

    it('shows the Home the alert is about', async () => {
        await openApp({
            homes: [LAKE, CITY],
            rows: [registration('lake'), registration('city')],
            url: '/energy',
        })
        expect(screen.getByText('Home is Lake House')).toBeTruthy()

        await tap('city-phone')

        expect(screen.getByText('Home is City Flat')).toBeTruthy()
        expect(screen.getByText('System screen')).toBeTruthy()
        expect(mockPhone.tap).toBeNull()
    })

    it('opens System of the current Home when the alert is no longer known', async () => {
        await openApp({ homes: [LAKE, CITY], url: '/energy' })
        await tap('gone')
        expect(screen.getByText('Home is Lake House')).toBeTruthy()
        expect(screen.getByText('System screen')).toBeTruthy()
    })
})
