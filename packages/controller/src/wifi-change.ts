import {
    ApiError,
    type ControllerNetwork,
    type ControllerNetworkErrorCode,
    type WifiChange,
    type WifiChangeFailure,
} from '@nemu/protocol'
import { SignedRefusal } from './access-client-keys.ts'
import type { ControllerConnection } from './connection.ts'
import type { AccessClientWord, Confirmation } from './copy.ts'

const WIFI_CHANGE_POLL_MS = 1_000
const ANSWER_LIMIT_MS = 5_000
const LOOK_AGAIN_MS = 10_000

export type AvailableControllerNetwork = Extract<
    ControllerNetwork,
    { available: true }
>

export type FollowWifiChangeOptions = {
    connection: Pick<
        ControllerConnection,
        | 'getControllerNetwork'
        | 'confirmControllerWifi'
        | 'getStatus'
        | 'reprobe'
    >
    confirms: boolean
    onNetwork: (network: ControllerNetwork) => void
    onSilence: () => void
    signal: AbortSignal
    pollMs?: number
    answerLimitMs?: number
    lookAgainMs?: number
}

export async function followWifiChange({
    connection,
    confirms,
    onNetwork,
    onSilence,
    signal,
    pollMs = WIFI_CHANGE_POLL_MS,
    answerLimitMs = ANSWER_LIMIT_MS,
    lookAgainMs = LOOK_AGAIN_MS,
}: FollowWifiChangeOptions): Promise<void> {
    let silentSince: number | null = null
    let lookedAt = Date.now()
    while (!signal.aborted) {
        try {
            const network = await within(
                answerLimitMs,
                connection.getControllerNetwork()
            )
            if (signal.aborted) return
            silentSince = null
            onNetwork(network)
            const change = network.available ? network.change : null
            if (!change) return
            if (
                confirms &&
                change.step === 'awaitingConfirmation' &&
                connection.getStatus().mode === 'lan'
            ) {
                const kept = await within(
                    answerLimitMs,
                    connection.confirmControllerWifi(change.id)
                )
                if (signal.aborted) return
                onNetwork(kept)
                return
            }
        } catch (error) {
            if (signal.aborted) return
            if (!(error instanceof SignedRefusal)) {
                silentSince ??= Date.now()
                onSilence()
            }
        }
        const { mode } = connection.getStatus()
        const lost = mode === 'lan' ? silentSince !== null : mode !== 'probing'
        if (lost && Date.now() - lookedAt >= lookAgainMs) {
            lookedAt = Date.now()
            await connection.reprobe().catch(() => {})
        }
        await pause(pollMs, signal)
    }
}

async function within<T>(limitMs: number, answer: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            answer,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('The Controller didn’t answer')),
                    limitMs
                )
            }),
        ])
    } finally {
        clearTimeout(timer)
    }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
        }
        const timer = setTimeout(done, ms)
        signal.addEventListener('abort', done)
        if (signal.aborted) done()
    })
}

export function withEndedChange(
    watched: WifiChange | null,
    network: ControllerNetwork
): ControllerNetwork {
    if (
        !watched ||
        !network.available ||
        network.change ||
        network.lastChange ||
        network.savedWifi?.ssid === watched.ssid
    ) {
        return network
    }
    return {
        ...network,
        lastChange: {
            id: watched.id,
            ssid: watched.ssid,
            outcome: 'rolledBack',
            reason: 'unknown',
        },
    }
}

export type WifiRollBack = {
    id: string
    ssid: string
    reason: WifiChangeFailure
}

export function canUnplugEthernet({
    connections,
    change,
}: AvailableControllerNetwork): boolean {
    const isConnected = (kind: 'ethernet' | 'wifi') =>
        connections.some(
            (connection) => connection.kind === kind && connection.connected
        )
    return change === null && isConnected('ethernet') && isConnected('wifi')
}

export function joinedWifiCopy(ssid: string): {
    title: string
    description: string
} {
    return {
        title: `The Controller is on ${ssid}`,
        description:
            'You can unplug the Ethernet cable now. The Controller’s address changes when you do, and Nemu finds it again.',
    }
}

export const controllerNetworkCopy = {
    title: 'Controller network',
    ethernet: 'Ethernet',
    wifi: 'Wi-Fi',
    connected: 'Connected',
    notConnected: 'Not connected',
    noAddress: 'No address yet',
    savedNotConnected: (ssid: string) =>
        `${ssid} is saved, and the Controller isn’t connected to it.`,
    ownersOnly: 'Only Owners can change Controller Wi-Fi.',
    needsHomeNetwork:
        'Connect to your Home network to change Controller Wi-Fi. The password isn’t sent over the Relay.',
    join: 'Join a Wi-Fi network',
    change: 'Change Wi-Fi network',
    joinAction: 'Join',
    joinBusy: 'Joining…',
    joinDetail: (accessClient: AccessClientWord) =>
        `The Controller tries the network first. If this ${accessClient} can’t reach it there, it goes back to the connection it has now. Stay here until it’s done.`,
    network: 'Network',
    password: 'Password',
    connections: 'The Controller’s connections',
    chooseNetwork: 'Choose a network',
    signal: (percent: number) => `Signal ${percent}%`,
    scanning: 'Looking for Wi-Fi networks…',
    scanAgain: 'Look again',
    noneFound: 'No Wi-Fi networks found',
    noneFoundDetail:
        'Move the Controller closer to your router, then look again.',
    supportAccessOn: 'Support access is on',
    supportAccessDetail:
        'Someone with the matching key can sign in to the Controller over your Home network. To turn it off, remove the USB stick and restart the Controller.',
    onlyConnection:
        'This is the Controller’s only connection. Plug in Ethernet to forget it.',
    loadFailed: 'Couldn’t load the Controller network',
    refreshFailed: 'Couldn’t refresh the Controller network',
    scanFailed: 'Couldn’t look for Wi-Fi networks',
    joinFailed: 'Couldn’t join the Wi-Fi network',
    forgetFailed: 'Couldn’t forget the Wi-Fi network',
} as const

export type FollowedWifiChange = WifiChange & {
    silent: boolean
    overRelay: boolean
}

export function wifiChangeCopy({
    ssid,
    step,
    secondsLeft,
    silent,
    overRelay,
}: FollowedWifiChange): { title: string; description: string } {
    const title = `Joining ${ssid}…`
    if (silent) {
        return {
            title,
            description:
                secondsLeft > 0
                    ? `Looking for the Controller on its new connection. It goes back by itself in ${secondsLeft}\u00a0s.`
                    : 'The Controller is going back to its previous connection. This can take a minute.',
        }
    }
    if (overRelay && step === 'awaitingConfirmation') {
        return {
            title,
            description: `The Controller joined, and the network can only be kept from there. Connect to your Home network, or the Controller goes back by itself in ${secondsLeft}\u00a0s.`,
        }
    }
    return {
        title,
        description:
            step === 'joining'
                ? `The connection may drop for a moment. The Controller goes back by itself in ${secondsLeft}\u00a0s if this doesn’t work.`
                : `Checking the Controller is still reachable. It goes back by itself in ${secondsLeft}\u00a0s if it isn’t.`,
    }
}

const ROLL_BACK_REASONS: Record<WifiChangeFailure, string> = {
    wrongPassword: 'The password is wrong.',
    networkNotFound: 'The network wasn’t found.',
    noAddress: 'The network gave the Controller no address.',
    notConfirmed:
        'Nemu couldn’t reach the Controller there in time. Check that your phone or browser is on the same network.',
    unknown: 'The join didn’t finish.',
}

export function wifiRolledBackCopy({
    ssid,
    reason,
}: Pick<WifiRollBack, 'ssid' | 'reason'>): {
    title: string
    description: string
} {
    return {
        title: `Couldn’t join ${ssid}`,
        description: `${ROLL_BACK_REASONS[reason]} The Controller is back on its previous connection.`,
    }
}

export function forgetWifiConfirmation(ssid: string): Confirmation {
    return {
        title: `Forget ${ssid}?`,
        body: 'The Controller leaves this network and stays on Ethernet. You need the password to join it again.',
        action: 'Forget',
        busy: 'Forgetting…',
    }
}

const REFUSALS: Record<ControllerNetworkErrorCode, string> = {
    owner_required: controllerNetworkCopy.ownersOnly,
    controller_network_unavailable:
        'Nemu can’t reach the Controller’s network settings. Try again in a minute.',
    commissioning_running: 'A Device is being added. Try again after it.',
    wifi_change_running:
        'The Controller is already joining a network. Try again after it.',
    wifi_change_not_found: 'The Controller already went back.',
    wifi_change_not_joined: 'The Controller hasn’t joined the network yet.',
    invalid_wifi_network: 'Type a network name of up to 32 characters.',
    invalid_wifi_password: 'A Wi-Fi password has 8 to 63 characters.',
    only_connection: controllerNetworkCopy.onlyConnection,
    no_saved_wifi: 'The Controller has no saved Wi-Fi network.',
}

export function joinWifiProblemCopy(error: unknown): {
    title: string
    description: string
    tone: 'destructive' | 'warning'
} {
    return error instanceof SignedRefusal
        ? {
              title: controllerNetworkCopy.joinFailed,
              description: controllerNetworkRefusalCopy(error),
              tone: 'destructive',
          }
        : {
              title: 'The Controller didn’t answer',
              description:
                  'It may still be joining the network. Nemu shows it here as soon as the Controller answers.',
              tone: 'warning',
          }
}

export function controllerNetworkRefusalCopy(error: unknown): string {
    const code = error instanceof ApiError ? error.code : ''
    return Object.hasOwn(REFUSALS, code)
        ? REFUSALS[code as ControllerNetworkErrorCode]
        : 'The Controller didn’t answer. Try again.'
}
