import {
    hostWithPort,
    LOCAL_LINK_PORT,
    type LocalLink,
    localLinkUrl,
    openWebSocketLink,
} from '@nemu/controller'
import { ApiError, type IdentifyResponse } from '@nemu/protocol'

export type LocalAddress = {
    host: string
    typed?: boolean
    controllerId?: string
}

export type TypedAddressStore = {
    get(controllerId: string): string | null
    set(controllerId: string, address: string): void
    clear(controllerId: string): void
}

export type LinkAttemptOutcome =
    | 'connected'
    | 'no_answer'
    | 'refused'
    | 'other_controller'
    | 'not_registered'
    | 'wrong_identity'
    | 'unfinished'

export type LinkAttempt = {
    host: string
    typed: boolean
    outcome: LinkAttemptOutcome
}

const OUTCOME_TEXT: Record<LinkAttemptOutcome, string> = {
    connected: 'Connected',
    no_answer: 'Nothing answered at this address',
    refused: 'The Controller here refused the connection',
    other_controller: 'Another Home’s Controller answered',
    not_registered: 'A Controller here has not finished installing',
    wrong_identity: 'It could not prove it is your Home’s Controller',
    unfinished:
        'The Controller here answered, but the connection did not finish',
}

export function attemptText(attempt: LinkAttempt): string {
    return OUTCOME_TEXT[attempt.outcome]
}

export const NO_CONTROLLER_FOUND =
    'No Controller found on this network. If your network blocks discovery, enter the Controller’s IP address.'

const IPV4 =
    /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const IPV6 = /^[0-9a-f:]+$/i

export function parseTypedAddress(text: string): string | null {
    const value = text.trim().replace(/^\[(.*)\]$/, '$1')
    if (IPV4.test(value)) return value
    if (value.includes(':') && IPV6.test(value) && value.length <= 39) {
        return value.toLowerCase()
    }
    return null
}

export function identifyUrl(host: string): string {
    return `http://${hostWithPort(host, LOCAL_LINK_PORT)}`
}

export function orderAddresses(addresses: LocalAddress[]): LocalAddress[] {
    const ordered = [
        ...addresses.filter((address) => address.typed),
        ...addresses.filter((address) => !address.typed),
    ]
    return ordered.filter(
        (address, index) =>
            ordered.findIndex((other) => other.host === address.host) === index
    )
}

export type OpenLink = (url: string, signal: AbortSignal) => Promise<LocalLink>

export const openAppLink: OpenLink = (url, signal) =>
    openWebSocketLink({ url, signal })

export type ReachOptions = {
    controllerId: string
    addresses: LocalAddress[]
    openLink: OpenLink
    identify?: (baseUrl: string) => Promise<IdentifyResponse>
    signal: AbortSignal
    onAttempt?: (attempt: LinkAttempt) => void
}

export async function reachController(
    options: ReachOptions
): Promise<{ link: LocalLink; host: string }> {
    const { controllerId, signal } = options
    const report = (address: LocalAddress, outcome: LinkAttemptOutcome) =>
        options.onAttempt?.({
            host: address.host,
            typed: address.typed === true,
            outcome,
        })
    for (const address of orderAddresses(options.addresses)) {
        if (signal.aborted) break
        if (address.controllerId && address.controllerId !== controllerId) {
            report(address, 'other_controller')
            continue
        }
        if (options.identify) {
            let identity: IdentifyResponse
            try {
                identity = await options.identify(identifyUrl(address.host))
            } catch {
                report(address, 'no_answer')
                continue
            }
            if (!identity.registered) {
                report(address, 'not_registered')
                continue
            }
            if (identity.controllerId !== controllerId) {
                report(address, 'other_controller')
                continue
            }
        }
        try {
            const link = await options.openLink(
                localLinkUrl(address.host),
                signal
            )
            report(address, 'connected')
            return { link, host: address.host }
        } catch {
            report(address, signal.aborted ? 'no_answer' : 'refused')
        }
    }
    throw new ApiError(
        'not_on_home_network',
        'No address on this network opened a Local link to this Controller'
    )
}

export type ReadUpdaterStatusNearOptions<T> = {
    controllerId: string
    hosts: Array<string | null | undefined>
    browseLan: () => Promise<LocalAddress[]>
    read: (host: string) => Promise<T>
}

export async function readUpdaterStatusNear<T>(
    options: ReadUpdaterStatusNearOptions<T>
): Promise<T> {
    const known = [
        ...new Set(options.hosts.filter((host): host is string => !!host)),
    ]
    for (const host of known) {
        try {
            return await options.read(host)
        } catch {}
    }
    const advertised = (await options.browseLan())
        .filter((address) => address.controllerId === options.controllerId)
        .map((address) => address.host)
        .filter((host) => !known.includes(host))
    for (const host of advertised) {
        try {
            return await options.read(host)
        } catch {}
    }
    throw new ApiError(
        'not_on_home_network',
        'No address on this network answered for this Home’s Updater'
    )
}
