/**
 * Reaching a Controller over the app's Local link (ADR-0044): a plain
 * WebSocket to `ws://<address>:6368/link`, at an address mDNS found or one
 * the person typed. The address proves nothing: requests are sealed to the
 * Controller key pinned at pairing, and pairing verifies the Controller's
 * signed start against its Controller ID. Each address tried is kept as an
 * attempt, so the phone can say why it did not reach the Controller there.
 */

import {
    type LocalLink,
    localLinkUrl,
    openWebSocketLink,
} from '@nemu/controller'
import { ApiError, type IdentifyResponse } from '@nemu/protocol'

/** The port Core answers `identify` and the Local link on. */
const CONTROLLER_PORT = 6368

/** Where a Controller might be on this network. */
export type LocalAddress = {
    /** An IP address or an mDNS host name, without brackets or a port. */
    host: string
    /** The person typed it, rather than mDNS finding it. */
    typed?: boolean
    /** The Controller ID mDNS advertised for this address, if any. */
    controllerId?: string
}

/**
 * The Controller IP address the person typed for each Home, for a network
 * that blocks mDNS. It stays on this phone.
 */
export type TypedAddressStore = {
    get(controllerId: string): string | null
    set(controllerId: string, address: string): void
    clear(controllerId: string): void
}

/** Why the phone did, or did not, reach the Controller at one address. */
export type LinkAttemptOutcome =
    /** The Local link to this Home's Controller opened here. */
    | 'connected'
    /** Nothing answered at this address in time. */
    | 'no_answer'
    /** A Controller answered here but would not open a Local link. */
    | 'refused'
    /** A different Home's Controller answered here. */
    | 'other_controller'
    /** A Controller here has not registered with Nemu yet. */
    | 'not_registered'
    /** It answered, but did not prove it is this Home's Controller. */
    | 'wrong_identity'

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
}

/** What one attempt tells the person, in a sentence. */
export function attemptText(attempt: LinkAttempt): string {
    return OUTCOME_TEXT[attempt.outcome]
}

/** Said when the phone found no address at all to try. */
export const NO_CONTROLLER_FOUND =
    'No Controller found on this network. If your network blocks discovery, enter the Controller’s IP address.'

const IPV4 =
    /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const IPV6 = /^[0-9a-f:]+$/i

/**
 * The IP address the person typed, trimmed and without brackets, or null
 * when it is not an IPv4 or IPv6 address.
 */
export function parseTypedAddress(text: string): string | null {
    const value = text.trim().replace(/^\[(.*)\]$/, '$1')
    if (IPV4.test(value)) return value
    if (value.includes(':') && IPV6.test(value) && value.length <= 39) {
        return value.toLowerCase()
    }
    return null
}

/** Where `identify` answers for a Controller at `host`. */
export function identifyUrl(host: string): string {
    const bracketed = host.includes(':') ? `[${host}]` : host
    return `http://${bracketed}:${CONTROLLER_PORT}`
}

/** Each host once, the typed one first. */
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

/** Opens the app's WebSocket Local link. */
export const openAppLink: OpenLink = (url, signal) =>
    openWebSocketLink({ url, signal })

export type ReachOptions = {
    controllerId: string
    addresses: LocalAddress[]
    openLink: OpenLink
    /**
     * Asks each address which Controller it is before opening a link, so
     * the phone links only to this Home's Controller. Without it, every
     * address mDNS did not tie to another Controller is tried.
     */
    identify?: (baseUrl: string) => Promise<IdentifyResponse>
    signal: AbortSignal
    onAttempt?: (attempt: LinkAttempt) => void
}

/**
 * Opens a Local link to `controllerId` at the first address where it
 * answers, in order. Rejects with `not_on_home_network` once no address
 * links, having reported each attempt.
 */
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
                if (signal.aborted) break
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
    /** Hosts this Home is known at, most likely first: where it last linked, then a typed address. */
    hosts: Array<string | null | undefined>
    /** mDNS, when no known host answers. */
    browseLan: () => Promise<LocalAddress[]>
    /** Reads the Updater's plain-HTTP status at one host. */
    read: (host: string) => Promise<T>
}

/**
 * Reads the Updater's status while Core is down (ADR-0043, ADR-0044): at
 * each host this Home is known at, then at each address mDNS advertises
 * for this Home's Controller ID. The Updater has no `identify`, so an
 * address mDNS ties to no Controller, or to another, is never read.
 */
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
