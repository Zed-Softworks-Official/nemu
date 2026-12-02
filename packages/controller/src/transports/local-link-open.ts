// Opening a Local link (ADR-0044). The browser opens a WebRTC data channel
// to Core with host candidates only: its offer goes to Core through the
// Convex setup mailbox, and it trusts the channel only once Core's signed
// answer verifies against the Controller ID it expected (ADR-0041). The
// app opens a WebSocket to `ws://<address>:6368/link`.

import {
    ApiError,
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    CONTROLLER_UNREGISTERED_ERROR_CODE,
} from '@nemu/protocol'
import {
    isControllerId,
    type LocalLinkPeer,
    verifyLocalLinkAnswer,
} from '@nemu/protocol/relay-crypto'
import type { ConvexReactClient } from 'convex/react'
import type { FunctionReference } from 'convex/server'
import { ConvexError } from 'convex/values'
import { z } from 'zod'
import {
    dataChannelPipe,
    type LinkDataChannel,
    type LinkWebSocket,
    webSocketPipe,
} from './link-pipes.ts'
import {
    type AttachLinkPipe,
    LocalLink,
    type LocalLinkOptions,
    linkClosed,
} from './local-link.ts'
import { UpdaterLink, type UpdaterLinkOptions } from './updater-link.ts'

/** The port Core serves Local links on: TCP for the app, UDP for WebRTC. */
export const LOCAL_LINK_PORT = 6368

/** The Convex setup mailbox, as the browser uses it. */
export type LocalLinkSetup = {
    /**
     * Posts an offer for a Controller and returns its setup ID, or rejects
     * once `signal` aborts first.
     */
    postOffer(
        args: { controllerId: string; offer: string },
        signal?: AbortSignal
    ): Promise<string>
    /** The Controller's signed answer, or `null` until it has answered. */
    answer(args: { setupId: string }): Promise<string | null>
}

/** The Convex functions of the setup mailbox (`setup:postOffer`, `setup:answer`). */
export type LocalLinkSetupApi = {
    postOffer: FunctionReference<
        'mutation',
        'public',
        { controllerId: string; offer: string },
        string
    >
    answer: FunctionReference<
        'query',
        'public',
        { setupId: string },
        string | null
    >
}

/** Convex has never heard of this Controller: it has not registered yet. */
function unregistered(error: unknown): unknown {
    const unknownController =
        error instanceof ConvexError &&
        typeof error.data === 'object' &&
        error.data !== null &&
        error.data.code === 'unknown_controller'
    return unknownController
        ? new ApiError(
              CONTROLLER_UNREGISTERED_ERROR_CODE,
              'This Controller has not registered with Nemu cloud yet'
          )
        : error
}

/**
 * When Convex auth is ready. After a reload the Convex client signs in a
 * moment after the page starts, and an offer posted before then fails.
 */
export type ConvexAuthReady = {
    ready: () => boolean
    pollMs?: number
}

/**
 * The setup mailbox through `convex`. With `auth`, an offer waits until
 * Convex auth is ready instead of failing; the link's own timeout bounds
 * the wait.
 */
export function convexLocalLinkSetup(
    convex: ConvexReactClient,
    api: LocalLinkSetupApi,
    auth?: ConvexAuthReady
): LocalLinkSetup {
    return {
        postOffer: async (args, signal) => {
            while (auth && !auth.ready()) {
                if (signal?.aborted) throw linkClosed()
                await new Promise((resolve) =>
                    setTimeout(resolve, auth.pollMs ?? 100)
                )
            }
            return convex
                .mutation(api.postOffer, args)
                .catch((error: unknown) => {
                    throw unregistered(error)
                })
        },
        answer: (args) => convex.query(api.answer, args),
    }
}

/** A data channel before it opens. */
export type OpeningDataChannel = LinkDataChannel & {
    binaryType: string
    readonly readyState: string
    addEventListener(type: 'open' | 'error', listener: () => void): void
}

/** The part of an `RTCPeerConnection` a Local link uses. */
export type LinkPeerConnection = {
    createDataChannel(
        label: string,
        options: { ordered: boolean }
    ): OpeningDataChannel
    createOffer(): Promise<{ type: RTCSdpType; sdp?: string }>
    setLocalDescription(description: {
        type: RTCSdpType
        sdp?: string
    }): Promise<void>
    readonly localDescription: { sdp: string } | null
    readonly iceGatheringState: string
    addEventListener(
        type: 'icegatheringstatechange',
        listener: () => void
    ): void
    setRemoteDescription(description: {
        type: 'answer'
        sdp: string
    }): Promise<void>
    close(): void
}

/**
 * No STUN or TURN server, ever: a link offers host candidates only, so it
 * can only ever be a direct route on the Home network (ADR-0044).
 */
function browserPeerConnection(): LinkPeerConnection {
    return new RTCPeerConnection({ iceServers: [] })
}

export type OpenWebRtcLinkOptions = {
    controllerId: string
    setup: LocalLinkSetup
    /** Aborting gives up on the link and closes whatever was opened. */
    signal: AbortSignal
    createPeerConnection?: () => LinkPeerConnection
    /** How often to look for the Controller's answer. Default 250 ms. */
    answerPollMs?: number
    link?: LocalLinkOptions
}

/** Resolves once `ready` says so, re-checking on each event `listen` hears. */
function until(
    signal: AbortSignal,
    listen: (check: () => void, fail: (error: unknown) => void) => void,
    ready: () => boolean
): Promise<void> {
    return new Promise((resolve, reject) => {
        let settled = false
        const done = (error?: unknown) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', aborted)
            if (error === undefined) resolve()
            else reject(error)
        }
        const aborted = () => done(linkClosed())
        signal.addEventListener('abort', aborted, { once: true })
        if (signal.aborted) return aborted()
        listen(
            () => {
                if (ready()) done()
            },
            (error) => done(error)
        )
        if (ready()) done()
    })
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', aborted)
            resolve()
        }, ms)
        const aborted = () => {
            clearTimeout(timer)
            reject(linkClosed())
        }
        if (signal.aborted) return aborted()
        signal.addEventListener('abort', aborted, { once: true })
    })
}

async function awaitAnswer(
    setup: LocalLinkSetup,
    setupId: string,
    signal: AbortSignal,
    pollMs: number
): Promise<string> {
    for (;;) {
        const answer = await setup.answer({ setupId })
        if (answer !== null) return answer
        await sleep(pollMs, signal)
    }
}

function impostor(): ApiError {
    return new ApiError(
        CONTROLLER_ID_MISMATCH_ERROR_CODE,
        'This Controller is not the one for this Home'
    )
}

type OpenVerifiedChannelOptions = {
    controllerId: string
    /** Who must have answered: Core, or the Updater that Core vouches for. */
    peer: LocalLinkPeer
    /** Hands the offer to the Controller and returns its signed answer. */
    exchange: (offer: string) => Promise<unknown>
    signal: AbortSignal
    createPeerConnection?: () => LinkPeerConnection
}

/**
 * Opens a host-only data channel whose answer the Controller signed. Refuses
 * it with `controller_id_mismatch`, before anything is sent on it, when the
 * answer is not signed by the key `controllerId` derives from, or does not
 * answer this offer. Returns the open channel, and a close that also closes
 * the peer connection.
 */
async function openVerifiedChannel(
    options: OpenVerifiedChannelOptions
): Promise<{ attach: AttachLinkPipe; close: () => void }> {
    const { controllerId, signal } = options
    const peer = (options.createPeerConnection ?? browserPeerConnection)()
    const close = () => peer.close()
    signal.addEventListener('abort', close, { once: true })
    try {
        const channel = peer.createDataChannel('nemu', { ordered: true })
        channel.binaryType = 'arraybuffer'
        await peer.setLocalDescription(await peer.createOffer())
        await until(
            signal,
            (check) => peer.addEventListener('icegatheringstatechange', check),
            () => peer.iceGatheringState === 'complete'
        )
        const offer = peer.localDescription?.sdp
        if (!offer) throw new ApiError('webrtc_failed', 'No offer was made')
        const signed = await options.exchange(offer)
        let answer: string
        try {
            ;({ answer } = verifyLocalLinkAnswer(signed, {
                peer: options.peer,
                controllerId,
                offer,
            }))
        } catch {
            throw impostor()
        }
        await peer.setRemoteDescription({ type: 'answer', sdp: answer })
        await until(
            signal,
            (check, fail) => {
                channel.addEventListener('open', check)
                const failed = () => fail(linkClosed())
                channel.addEventListener('error', failed)
                channel.addEventListener('close', failed)
            },
            () => channel.readyState === 'open'
        )
        return { attach: dataChannelPipe(channel), close }
    } catch (error) {
        close()
        throw signal.aborted ? linkClosed() : error
    } finally {
        signal.removeEventListener('abort', close)
    }
}

/**
 * Opens the browser's Local link to `controllerId`, through the Convex
 * setup mailbox. Refuses the link with `controller_id_mismatch` when the
 * answer does not verify (see `openVerifiedChannel`).
 */
export async function openWebRtcLink(
    options: OpenWebRtcLinkOptions
): Promise<LocalLink> {
    const { controllerId, setup, signal } = options
    const { attach, close } = await openVerifiedChannel({
        peer: 'core',
        controllerId,
        signal,
        ...(options.createPeerConnection && {
            createPeerConnection: options.createPeerConnection,
        }),
        exchange: async (offer) => {
            const setupId = await setup.postOffer(
                { controllerId, offer },
                signal
            )
            const signed = await awaitAnswer(
                setup,
                setupId,
                signal,
                options.answerPollMs ?? 250
            )
            try {
                return JSON.parse(signed)
            } catch {
                throw impostor()
            }
        },
    })
    const link = new LocalLink(attach, options.link)
    link.closed.addEventListener('abort', close, { once: true })
    return link
}

export type OpenUpdaterLinkOptions = {
    controllerId: string
    /**
     * Sends the offer to Core as an `openUpdaterLink` request on the Local
     * link, and returns Core's signed answer for the Updater.
     */
    exchange: (offer: string) => Promise<unknown>
    signal: AbortSignal
    createPeerConnection?: () => LinkPeerConnection
    link?: UpdaterLinkOptions
}

/**
 * Opens the browser's link to the Updater (ADR-0044). Core passes the offer
 * to the Updater and signs its answer with the Controller identity key, so
 * the link is refused unless that signature verifies, as for Core's own.
 */
export async function openUpdaterLink(
    options: OpenUpdaterLinkOptions
): Promise<UpdaterLink> {
    const { attach, close } = await openVerifiedChannel({
        ...options,
        peer: 'updater',
    })
    const link = new UpdaterLink(attach, options.link)
    link.closed.addEventListener('abort', close, { once: true })
    return link
}

/** A WebSocket before it opens. */
export type OpeningWebSocket = LinkWebSocket & {
    readonly readyState: number
    addEventListener(type: 'open' | 'error', listener: () => void): void
}

const WEB_SOCKET_OPEN = 1

/** The app's Local link address for a Controller at `host`. */
export function localLinkUrl(host: string): string {
    const bracketed = host.includes(':') ? `[${host}]` : host
    return `ws://${bracketed}:${LOCAL_LINK_PORT}/link`
}

export type OpenWebSocketLinkOptions = {
    url: string
    signal: AbortSignal
    createWebSocket?: (url: string) => OpeningWebSocket
    link?: LocalLinkOptions
}

/**
 * Opens the app's Local link. The WebSocket proves nothing about the
 * Controller: every request on it is sealed to the pinned Controller key,
 * and a pairing verifies the Controller's signed start.
 */
export async function openWebSocketLink(
    options: OpenWebSocketLinkOptions
): Promise<LocalLink> {
    const { signal } = options
    const socket = (options.createWebSocket ?? ((url) => new WebSocket(url)))(
        options.url
    )
    const close = () => socket.close()
    signal.addEventListener('abort', close, { once: true })
    try {
        await until(
            signal,
            (check, fail) => {
                socket.addEventListener('open', check)
                const failed = () =>
                    fail(
                        new ApiError(
                            'network_error',
                            `Could not reach the Controller at ${options.url}`
                        )
                    )
                socket.addEventListener('error', failed)
                socket.addEventListener('close', failed)
            },
            () => socket.readyState === WEB_SOCKET_OPEN
        )
        return new LocalLink(webSocketPipe(socket), options.link)
    } catch (error) {
        close()
        throw signal.aborted ? linkClosed() : error
    } finally {
        signal.removeEventListener('abort', close)
    }
}

const onYourNetworkSchema = z.object({
    controllers: z.array(
        z.object({ controllerId: z.string(), name: z.string() })
    ),
})

export type ControllerOnYourNetwork = { controllerId: string; name: string }

/**
 * The Controllers waiting to be claimed on this browser's network, from
 * Convex's `GET /controllers/on-your-network`. A wrong entry cannot lead to
 * a claim: the link to it must still verify and be direct.
 */
export async function controllersOnYourNetwork(options: {
    /** The Convex site URL (`*.convex.site`). */
    siteUrl: string
    /** A Convex session token for the signed-in Account. */
    token: string
    fetch?: typeof fetch
}): Promise<ControllerOnYourNetwork[]> {
    const response = await (options.fetch ?? fetch)(
        `${options.siteUrl.replace(/\/$/, '')}/controllers/on-your-network`,
        { headers: { authorization: `Bearer ${options.token}` } }
    )
    if (!response.ok) {
        throw new ApiError(
            'network_error',
            `Listing the Controllers on this network failed (${response.status})`,
            response.status
        )
    }
    const { controllers } = onYourNetworkSchema.parse(await response.json())
    return controllers.filter((controller) =>
        isControllerId(controller.controllerId)
    )
}

/**
 * The Controller ID a claim link names (`/setup?controller=<id>`), or
 * `null` when it names none.
 */
export function claimLinkControllerId(search: string): string | null {
    const value = new URLSearchParams(search).get('controller')
    return isControllerId(value) ? value : null
}
