import { unreachableDetail } from '@nemu/controller'
import {
    controllerNetworkCopy as copy,
    forgetWifiConfirmation,
    joinedWifiCopy,
    wifiRolledBackCopy,
} from '@nemu/controller/controller-network'
import { FakeController, FakeTransport } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import { router } from 'expo-router'
import { act, fireEvent, screen } from 'expo-router/testing-library'
import * as SecureStore from 'expo-secure-store'
import { AccessibilityInfo } from 'react-native'

import { openApp, pass } from '~/test/updates-app'

jest.mock('react-native-drawer-layout', () => {
    const { createContext } = require('react')
    const { View } = require('react-native')
    return {
        Drawer: ({ children }: { children: React.ReactNode }) => (
            <View>{children}</View>
        ),
        DrawerProgressContext: createContext(undefined),
        useDrawerProgress: () => ({ value: 0 }),
    }
})

jest.mock('~/components/home-session', () => ({
    useHomeSession: () => ({
        activeHome: { controllerId: 'lake', name: 'Lake House' },
        clearPairing: () => {},
        switchHome: () => {},
        localLinkSearch: { kind: 'none' },
        typedAddress: null,
        setTypedAddress: () => {},
    }),
}))

const PASSWORD = 'warm-embers'
const HEARTH = 'Hearth · Signal 82%'
const PORCH = 'Porch guest · Signal 41%'
const COUNTDOWN = /goes back by itself in \d+\ss/
const CHECKING = /^Checking the Controller is still reachable/
const LOOKING = /^Looking for the Controller on its new connection/
const JOINED = joinedWifiCopy('Hearth').title

beforeEach(() => {
    ;(SecureStore as unknown as { __reset: () => void }).__reset()
    jest.useFakeTimers({ now: Date.parse('2026-01-01T12:00:00Z') })
})
afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
})

function lake({
    role = 'owner',
    via = 'lan',
    supportAccess = false,
}: {
    role?: SessionRole
    via?: 'lan' | 'relay'
    supportAccess?: boolean
} = {}): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: ['phone-access-client'],
        role,
    })
    controller.clientNetwork.homeNetwork = via === 'lan'
    controller.useNemuOsNetwork()
    controller.releaseStatus = {
        platformVersion: '0.4.9',
        channel: 'stable',
        newerReleaseAvailable: false,
        maintenanceMode: false,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
        os: {
            osVersion: '0.3.0',
            board: 'pi5',
            osRelease: { result: 'noneToInstall' },
            updateWindow: {
                start: '03:00',
                end: '05:00',
                timezone: 'Europe/Berlin',
            },
            supportAccess,
        },
    }
    return controller
}

function onWifi(controller: FakeController) {
    controller.startWifiChange({ ssid: 'Hearth', password: PASSWORD })
    controller.finishWifiJoin()
    controller.keepWifi('wifi-change-1')
    controller.wifiConfirmations.length = 0
    return controller
}

const openSettings = (controller: FakeController) =>
    openApp(controller, '/settings')

const button = (name: string) => screen.getByRole('button', { name })
const press = async (name: string) => {
    await act(async () => {
        fireEvent.press(button(name))
    })
    await pass(0)
}
const passwordField = () => screen.getByLabelText(copy.password)
const typePassword = (password: string) =>
    act(async () => {
        fireEvent.changeText(passwordField(), password)
    })
const isDisabled = (name: string) =>
    Boolean(button(name).props.accessibilityState?.disabled)

async function chooseHearth() {
    await press(copy.join)
    await press(HEARTH)
}

async function join(password = PASSWORD) {
    await chooseHearth()
    await typePassword(password)
    await press(copy.joinAction)
}

function held<T>() {
    let settle = {} as {
        resolve: (value: T) => void
        reject: (cause: unknown) => void
    }
    const answer = new Promise<T>((resolve, reject) => {
        settle = { resolve, reject }
    })
    return { answer, ...settle }
}

describe('the connections', () => {
    it('shows each connection with its state and address', async () => {
        await openSettings(lake())
        expect(screen.getByRole('header', { name: copy.title })).toBeTruthy()
        expect(screen.getByText(copy.ethernet)).toBeTruthy()
        expect(screen.getByText('192.168.1.20')).toBeTruthy()
        expect(screen.getAllByText(copy.connected)).toHaveLength(1)
        expect(screen.getByText(copy.wifi)).toBeTruthy()
        expect(screen.getAllByText(copy.notConnected)).toHaveLength(1)
    })

    it('shows the network name and signal of Wi-Fi', async () => {
        await openSettings(onWifi(lake()))
        expect(screen.getByText(HEARTH)).toBeTruthy()
        expect(screen.getByText('192.168.1.57')).toBeTruthy()
        expect(screen.getAllByText(copy.connected)).toHaveLength(2)
    })

    it('says when the saved network isn’t connected, until a join starts', async () => {
        const controller = onWifi(lake())
        const network = controller.requireControllerNetwork()
        for (const connection of network.connections) {
            if (connection.kind === 'wifi') connection.connected = false
        }
        await openSettings(controller)
        expect(screen.getByText(copy.savedNotConnected('Hearth'))).toBeTruthy()
        expect(screen.queryByText(JOINED)).toBeNull()

        await press(copy.change)
        await press(HEARTH)
        await typePassword(PASSWORD)
        await press(copy.joinAction)
        expect(screen.getByText('Joining Hearth…')).toBeTruthy()
        expect(screen.queryByText(copy.savedNotConnected('Hearth'))).toBeNull()
    })

    it('shows nothing when Nemu doesn’t manage the network', async () => {
        const controller = lake()
        controller.controllerNetwork = { available: false }
        await openSettings(controller)
        expect(screen.getByText('Settings')).toBeTruthy()
        expect(screen.queryByText(copy.title)).toBeNull()
    })
})

describe('joining', () => {
    it('joins, confirms by itself and says the Controller is on Wi-Fi', async () => {
        const controller = lake()
        await openSettings(controller)
        await join()

        expect(screen.getByText('Joining Hearth…')).toBeTruthy()
        expect(screen.getByText(/back by itself in 90\ss/)).toBeTruthy()
        expect(screen.queryByLabelText(copy.password)).toBeNull()
        await pass(3_000)
        expect(controller.wifiConfirmations).toEqual([])

        controller.finishWifiJoin()
        await pass(1_500)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.queryByText('Joining Hearth…')).toBeNull()
        expect(screen.getByText(JOINED)).toBeTruthy()
        expect(
            screen.getByText(joinedWifiCopy('Hearth').description)
        ).toBeTruthy()
        expect(screen.getByText(HEARTH)).toBeTruthy()
    })

    it('counts down between answers', async () => {
        const controller = lake()
        await openSettings(controller)
        await join()
        const silent = held<never>()
        jest.spyOn(
            FakeTransport.prototype,
            'getControllerNetwork'
        ).mockReturnValue(silent.answer)
        await pass(3_000)
        expect(screen.getByText(/back by itself in 8[67]\ss/)).toBeTruthy()
    })

    it('confirms only after a fresh answer from the Controller', async () => {
        const controller = lake()
        await openSettings(controller)
        const calls: string[] = []
        let silent = true
        const { getControllerNetwork, confirmControllerWifi } =
            FakeTransport.prototype
        jest.spyOn(
            FakeTransport.prototype,
            'getControllerNetwork'
        ).mockImplementation(async function (this: FakeTransport) {
            calls.push('asked')
            if (silent) throw new Error('Network Error')
            const network = await getControllerNetwork.call(this)
            calls.push('answered')
            return network
        })
        jest.spyOn(
            FakeTransport.prototype,
            'confirmControllerWifi'
        ).mockImplementation(async function (this: FakeTransport, id: string) {
            calls.push('confirmed')
            return await confirmControllerWifi.call(this, id)
        })

        await join()
        controller.finishWifiJoin()
        await pass(20_000)
        expect(calls).toContain('asked')
        expect(calls).not.toContain('confirmed')
        expect(controller.wifiConfirmations).toEqual([])
        expect(screen.getByText(LOOKING)).toBeTruthy()

        silent = false
        calls.length = 0
        await pass(1_500)
        expect(calls.slice(0, 3)).toEqual(['asked', 'answered', 'confirmed'])
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText(JOINED)).toBeTruthy()
    })

    it('joins nothing until a network is chosen', async () => {
        await openSettings(lake())
        await press(copy.join)
        expect(button(copy.chooseNetwork)).toBeTruthy()
        expect(screen.queryByLabelText(copy.password)).toBeNull()
        expect(isDisabled(copy.joinAction)).toBe(true)
        await press(HEARTH)
        expect(screen.queryByText(copy.chooseNetwork)).toBeNull()
        expect(passwordField()).toBeTruthy()
    })

    it('shows a join whose answer was lost as soon as the Controller answers', async () => {
        const controller = lake()
        await openSettings(controller)
        jest.spyOn(
            FakeTransport.prototype,
            'joinControllerWifi'
        ).mockImplementationOnce(async (request) => {
            controller.startWifiChange(request)
            throw new Error('Network Error')
        })
        await join()
        await pass(1_500)
        expect(screen.getByText('Joining Hearth…')).toBeTruthy()
        expect(screen.queryByText('The Controller didn’t answer')).toBeNull()
        controller.finishWifiJoin()
        await pass(1_500)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText(JOINED)).toBeTruthy()
    })

    it('sends no password to an open network', async () => {
        const controller = lake()
        const sent = jest.spyOn(controller, 'startWifiChange')
        await openSettings(controller)
        await chooseHearth()
        await typePassword(PASSWORD)
        await press(PORCH)
        expect(screen.queryByLabelText(copy.password)).toBeNull()
        await press(copy.joinAction)
        expect(sent).toHaveBeenCalledWith({ ssid: 'Porch guest' })
    })

    it('keeps the form and says why when the join is refused', async () => {
        const controller = lake()
        controller.deviceBeingAdded = true
        await openSettings(controller)
        await join()
        expect(screen.getByText(copy.joinFailed)).toBeTruthy()
        expect(
            screen.getByText('A Device is being added. Try again after it.')
        ).toBeTruthy()
        expect(passwordField()).toBeTruthy()
        expect(screen.queryByText(COUNTDOWN)).toBeNull()
    })

    it('says when no network is found, and looks again', async () => {
        const controller = lake()
        const near = controller.wifiInReach
        controller.wifiInReach = []
        await openSettings(controller)
        await press(copy.join)
        expect(screen.getByText(copy.noneFound)).toBeTruthy()
        expect(screen.queryByText(copy.joinAction)).toBeNull()

        controller.wifiInReach = near
        await press(copy.scanAgain)
        expect(button(HEARTH)).toBeTruthy()
    })

    it('says when it couldn’t look, and tries again', async () => {
        const controller = lake()
        await openSettings(controller)
        const look = jest
            .spyOn(FakeTransport.prototype, 'listControllerWifiNetworks')
            .mockRejectedValue(new Error('secret stack trace'))
        await press(copy.join)
        expect(screen.getByText(copy.scanFailed)).toBeTruthy()
        expect(screen.queryByText(/stack trace/)).toBeNull()
        look.mockRestore()
        await press('Try again')
        expect(screen.queryByText(copy.scanFailed)).toBeNull()
        expect(button(HEARTH)).toBeTruthy()
    })
})

describe('closing the sheet during a join', () => {
    const sheetOpen = (app: Awaited<ReturnType<typeof openSettings>>) =>
        app.getSegments().at(-1) === 'join-wifi'

    it('opens above Settings, and closes itself when the join starts', async () => {
        const controller = lake()
        const app = await openSettings(controller)
        await press(copy.join)
        expect(app.getSegments().slice(-2)).toEqual(['settings', 'join-wifi'])
        await press(HEARTH)
        await typePassword(PASSWORD)
        await press(copy.joinAction)
        expect(app.getSegments().at(-1)).toBe('settings')
        expect(screen.getByText('Joining Hearth…')).toBeTruthy()
    })

    it('keeps following, and confirms, when it was closed before the answer', async () => {
        const controller = lake()
        const app = await openSettings(controller)
        const request = held<void>()
        const { joinControllerWifi } = FakeTransport.prototype
        jest.spyOn(
            FakeTransport.prototype,
            'joinControllerWifi'
        ).mockImplementationOnce(async function (this: FakeTransport, wifi) {
            await request.answer
            return await joinControllerWifi.call(this, wifi)
        })
        await join()
        expect(sheetOpen(app)).toBe(true)
        await press('Done')
        expect(sheetOpen(app)).toBe(false)

        await act(async () => request.resolve())
        await pass(0)
        expect(screen.getByText('Joining Hearth…')).toBeTruthy()
        controller.finishWifiJoin()
        await pass(1_500)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText(JOINED)).toBeTruthy()
        expect(app.getSegments().at(-1)).toBe('settings')
    })

    it('keeps following when the phone lost the network before the answer', async () => {
        const controller = lake()
        const app = await openSettings(controller)
        const request = held<never>()
        jest.spyOn(
            FakeTransport.prototype,
            'joinControllerWifi'
        ).mockImplementationOnce(async (wifi) => {
            controller.startWifiChange(wifi)
            controller.restart()
            return await request.answer
        })
        await join()
        await press('Done')
        await act(async () => request.reject(new Error('Network Error')))
        await pass(1_000)
        expect(screen.getByText('The Controller didn’t answer')).toBeTruthy()
        await pass(20_000)
        expect(controller.wifiConfirmations).toEqual([])

        controller.finishWifiJoin()
        controller.finishRestart()
        await pass(15_000)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText(JOINED)).toBeTruthy()
        expect(screen.queryByText('The Controller didn’t answer')).toBeNull()
        expect(app.getSegments().at(-1)).toBe('settings')
    })

    it('keeps following after Settings is left too', async () => {
        const controller = lake()
        const app = await openSettings(controller)
        await join()
        await act(async () => router.replace('/energy'))
        expect(app.getSegments().at(-1)).toBe('energy')
        controller.finishWifiJoin()
        await pass(1_500)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
    })

    it('says in Settings why a join was refused after it was closed', async () => {
        const controller = lake()
        await openSettings(controller)
        const request = held<void>()
        const { joinControllerWifi } = FakeTransport.prototype
        jest.spyOn(
            FakeTransport.prototype,
            'joinControllerWifi'
        ).mockImplementationOnce(async function (this: FakeTransport, wifi) {
            await request.answer
            return await joinControllerWifi.call(this, wifi)
        })
        await join()
        await press('Done')
        controller.deviceBeingAdded = true
        await act(async () => request.resolve())
        await pass(0)
        expect(screen.getByText(copy.joinFailed)).toBeTruthy()
        await press('Dismiss')
        expect(screen.queryByText(copy.joinFailed)).toBeNull()
    })

    it('can’t join from an open sheet while the network can’t be read', async () => {
        const app = await openSettings(lake())
        await chooseHearth()
        await typePassword(PASSWORD)
        expect(isDisabled(copy.joinAction)).toBe(false)
        const read = jest
            .spyOn(FakeTransport.prototype, 'getControllerNetwork')
            .mockRejectedValue(new Error('Network Error'))
        await pass(6_000)
        expect(sheetOpen(app)).toBe(true)
        expect(screen.getByText(copy.refreshFailed)).toBeTruthy()
        expect(isDisabled(copy.joinAction)).toBe(true)

        read.mockRestore()
        await press('Try again')
        expect(screen.queryByText(copy.refreshFailed)).toBeNull()
        expect(isDisabled(copy.joinAction)).toBe(false)
        expect(passwordField().props.value).toBe(PASSWORD)
    })

    it('reads the network only while Settings is in use', async () => {
        const controller = lake()
        const read = jest.spyOn(FakeTransport.prototype, 'getControllerNetwork')
        await openApp(controller, '/')
        await pass(11_000)
        expect(read).not.toHaveBeenCalled()
        await act(async () => router.navigate('/settings'))
        await pass(6_000)
        expect(read.mock.calls.length).toBeGreaterThanOrEqual(2)
        await press(copy.join)
        read.mockClear()
        await pass(11_000)
        expect(read).toHaveBeenCalled()
    })
})

describe('the password', () => {
    it('is hidden, and kept from the phone’s password autofill', async () => {
        await openSettings(lake())
        await chooseHearth()
        expect(isDisabled(copy.joinAction)).toBe(true)
        expect(passwordField().props).toMatchObject({
            secureTextEntry: true,
            autoComplete: 'off',
            importantForAutofill: 'no',
            textContentType: 'oneTimeCode',
            autoCorrect: false,
            autoCapitalize: 'none',
        })
    })

    it('is gone as soon as the request is sent, and never in an error', async () => {
        const controller = lake()
        await openSettings(controller)
        const request = held<never>()
        const sent = jest
            .spyOn(FakeTransport.prototype, 'joinControllerWifi')
            .mockReturnValue(request.answer)
        await join()
        expect(sent).toHaveBeenCalledWith({
            ssid: 'Hearth',
            password: PASSWORD,
        })
        expect(button(copy.joinBusy)).toBeTruthy()
        expect(passwordField().props.value).toBe('')
        expect(JSON.stringify(screen.toJSON())).not.toContain(PASSWORD)

        await act(async () => {
            request.reject(new Error(`join failed: ${PASSWORD}`))
        })
        expect(screen.getByText('The Controller didn’t answer')).toBeTruthy()
        expect(screen.queryByText(copy.joinFailed)).toBeNull()
        expect(passwordField().props.value).toBe('')
        expect(JSON.stringify(screen.toJSON())).not.toContain(PASSWORD)
    })

    it('is not carried over to another network', async () => {
        const controller = lake()
        controller.wifiInReach.push({
            ssid: 'Attic',
            signal: 30,
            needsPassword: true,
        })
        await openSettings(controller)
        await chooseHearth()
        await typePassword(PASSWORD)
        await press('Attic · Signal 30%')
        expect(passwordField().props.value).toBe('')
    })
})

describe('a join that goes back', () => {
    it('says the password is wrong', async () => {
        const controller = lake()
        await openSettings(controller)
        await join('cold-embers')
        controller.finishWifiJoin()
        await pass(1_500)

        const told = wifiRolledBackCopy({
            ssid: 'Hearth',
            reason: 'wrongPassword',
        })
        expect(screen.getByText(told.title)).toBeTruthy()
        expect(screen.getByText(told.description)).toBeTruthy()
        expect(controller.wifiConfirmations).toEqual([])

        await press('Dismiss')
        expect(screen.queryByText(told.title)).toBeNull()
        await chooseHearth()
        expect(passwordField().props.value).toBe('')
    })

    it('says the phone couldn’t reach the Controller there', async () => {
        const controller = lake()
        await openSettings(controller)
        await join()
        controller.finishWifiJoin()
        controller.restart()
        await pass(60_000)
        controller.rollBackWifi('notConfirmed')
        controller.finishRestart()
        await pass(15_000)

        const told = wifiRolledBackCopy({
            ssid: 'Hearth',
            reason: 'notConfirmed',
        })
        expect(screen.getByText(told.title)).toBeTruthy()
        expect(screen.getByText(told.description)).toBeTruthy()
        expect(controller.wifiConfirmations).toEqual([])
        expect(screen.queryByText(COUNTDOWN)).toBeNull()
    })
})

describe('the connection dropping during a join', () => {
    it('keeps the countdown, and confirms when the phone is back', async () => {
        const controller = lake()
        await openSettings(controller)
        await join()
        controller.restart()
        for (let second = 0; second < 25; second += 1) {
            await pass(1_000)
            expect(screen.getByText('Joining Hearth…')).toBeTruthy()
            expect(screen.getByText(COUNTDOWN)).toBeTruthy()
        }
        expect(screen.getByText(LOOKING)).toBeTruthy()
        expect(screen.getByText('Can’t reach the Controller')).toBeTruthy()

        controller.finishWifiJoin()
        controller.finishRestart()
        await pass(15_000)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText(JOINED)).toBeTruthy()
    })

    it('keeps the countdown on the Relay, and doesn’t confirm from there', async () => {
        const controller = lake()
        await openSettings(controller)
        await join()
        controller.clientNetwork.homeNetwork = false
        controller.loseLan()
        controller.finishWifiJoin()
        for (const transport of controller.connectedTransports()) {
            transport.close()
        }
        await pass(20_000)
        expect(
            screen.getByText(/Connect to your Home network, or/)
        ).toBeTruthy()
        expect(controller.wifiConfirmations).toEqual([])

        controller.clientNetwork.homeNetwork = true
        controller.lanReachable = true
        await pass(20_000)
        expect(controller.wifiConfirmations).toEqual(['wifi-change-1'])
        expect(screen.getByText(JOINED)).toBeTruthy()
    })

    it('speaks each step once, and not every second', async () => {
        const spoken = jest.spyOn(AccessibilityInfo, 'announceForAccessibility')
        const controller = lake()
        await openSettings(controller)
        spoken.mockClear()
        await join()
        await pass(10_000)
        expect(spoken.mock.calls).toEqual([
            [expect.stringMatching(/^Joining Hearth… The connection may drop/)],
        ])
        expect(
            screen.getByText('Joining Hearth…').parent?.parent?.parent?.props
                .accessibilityLiveRegion
        ).toBe('none')

        controller.finishWifiJoin()
        await pass(2_000)
        expect(spoken).toHaveBeenLastCalledWith(JOINED)
    })
})

describe('forgetting', () => {
    const confirmation = forgetWifiConfirmation('Hearth')

    it('asks first, then forgets', async () => {
        const controller = onWifi(lake())
        await openSettings(controller)
        await press('Forget Hearth')
        expect(screen.getByText(confirmation.title)).toBeTruthy()
        expect(screen.getByText(confirmation.body)).toBeTruthy()
        expect(controller.requireControllerNetwork().savedWifi).not.toBeNull()
        await press('Cancel')
        expect(screen.queryByText(confirmation.title)).toBeNull()

        await press('Forget Hearth')
        await press(confirmation.action)
        expect(controller.requireControllerNetwork().savedWifi).toBeNull()
        expect(screen.queryByText(HEARTH)).toBeNull()
        expect(button(copy.join)).toBeTruthy()
    })

    it('isn’t offered when Wi-Fi is the only connection, and says why', async () => {
        const controller = onWifi(lake())
        controller.unplugEthernet()
        await openSettings(controller)
        expect(screen.queryByRole('button', { name: /^Forget/ })).toBeNull()
        expect(screen.getByText(copy.onlyConnection)).toBeTruthy()
        expect(screen.queryByText(JOINED)).toBeNull()
        expect(button(copy.change)).toBeTruthy()

        controller.plugEthernetIn()
        await pass(5_000)
        expect(button('Forget Hearth')).toBeTruthy()
    })

    it('says why when it fails', async () => {
        const controller = onWifi(lake())
        await openSettings(controller)
        await press('Forget Hearth')
        controller.unplugEthernet()
        await press(confirmation.action)
        expect(screen.getByText(copy.forgetFailed)).toBeTruthy()
        expect(screen.getByText(copy.onlyConnection)).toBeTruthy()
    })
})

describe('who can change it', () => {
    it.each([
        'lan',
        'relay',
    ] as const)('shows a Member the connections and no controls over %s', async (via) => {
        await openSettings(onWifi(lake({ role: 'member', via })))
        expect(screen.getByText(HEARTH)).toBeTruthy()
        expect(screen.getByText(copy.ownersOnly)).toBeTruthy()
        expect(screen.queryByText(copy.needsHomeNetwork)).toBeNull()
        expect(screen.queryByText(copy.change)).toBeNull()
        expect(screen.queryByText('Forget')).toBeNull()
    })

    it('shows a Member a join under way, and never confirms it', async () => {
        const controller = lake({ role: 'member' })
        controller.startWifiChange({ ssid: 'Hearth', password: PASSWORD })
        controller.finishWifiJoin()
        await openSettings(controller)
        await pass(5_000)
        expect(screen.getByText(CHECKING)).toBeTruthy()
        expect(controller.wifiConfirmations).toEqual([])
    })

    it('is read-only for an Owner over the Relay', async () => {
        await openSettings(onWifi(lake({ via: 'relay' })))
        expect(screen.getByText(HEARTH)).toBeTruthy()
        expect(screen.getByText(copy.needsHomeNetwork)).toBeTruthy()
        expect(screen.queryByText(copy.change)).toBeNull()
        expect(screen.queryByText('Forget')).toBeNull()
    })
})

describe('support access', () => {
    it.each(['owner', 'member'] as const)('warns an %s', async (role) => {
        await openSettings(lake({ role, supportAccess: true }))
        expect(screen.getByText(copy.supportAccessOn)).toBeTruthy()
        expect(screen.getByText(copy.supportAccessDetail)).toBeTruthy()
    })

    it('says nothing while it is off', async () => {
        await openSettings(lake())
        expect(screen.queryByText(copy.supportAccessOn)).toBeNull()
    })
})

describe('reading', () => {
    it('shows a spinner, then why the first read failed', async () => {
        const first = held<never>()
        const read = jest
            .spyOn(FakeTransport.prototype, 'getControllerNetwork')
            .mockReturnValue(first.answer)
        await openSettings(lake())
        expect(screen.getByLabelText(copy.title)).toBeTruthy()

        await act(async () => {
            first.reject(new Error('Network Error'))
        })
        expect(screen.getByText(copy.loadFailed)).toBeTruthy()
        read.mockRestore()
        await press('Try again')
        expect(screen.queryByText(copy.loadFailed)).toBeNull()
        expect(screen.getByText('192.168.1.20')).toBeTruthy()
    })

    it('keeps the values and turns controls off while the Controller is unreachable', async () => {
        const controller = onWifi(lake())
        await openSettings(controller)
        await act(async () => controller.restart())
        await pass(1_000)
        expect(screen.getByText('192.168.1.20')).toBeTruthy()
        expect(isDisabled(copy.change)).toBe(true)
        expect(isDisabled('Forget Hearth')).toBe(true)
        expect(screen.queryByText(JOINED)).toBeNull()
        expect(screen.getAllByText('Can’t reach the Controller')).toHaveLength(
            1
        )
        expect(screen.queryByText(copy.refreshFailed)).toBeNull()

        const read = jest
            .spyOn(FakeTransport.prototype, 'getControllerNetwork')
            .mockRejectedValue(new Error('Network Error'))
        controller.finishRestart()
        await pass(12_000)
        expect(screen.getByText(copy.refreshFailed)).toBeTruthy()
        expect(screen.getByText('192.168.1.20')).toBeTruthy()
        expect(isDisabled(copy.change)).toBe(true)

        read.mockRestore()
        await press('Try again')
        expect(screen.queryByText(copy.refreshFailed)).toBeNull()
        expect(isDisabled(copy.change)).toBe(false)
    })

    it('adds no second notice when the Controller was never reached', async () => {
        const controller = lake()
        controller.goOffline()
        await openSettings(controller)
        await pass(1_000)
        expect(screen.getAllByText('Can’t reach the Controller')).toHaveLength(
            1
        )
        expect(
            screen.getByText(unreachableDetail.nothingLoaded(copy.connections))
        ).toBeTruthy()
    })
})
