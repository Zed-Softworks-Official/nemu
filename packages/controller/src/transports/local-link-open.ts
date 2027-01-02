import {
    ApiError,
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    CONTROLLER_UNREGISTERED_ERROR_CODE,
} from '@nemu/protocol'
import {
    type LocalLinkPeer,
    verifyLocalLinkAnswer,
} from '@nemu/protocol/relay-crypto'
import type { ConvexReactClient } from 'convex/react'
import type { FunctionReference } from 'convex/server'
import { ConvexError } from 'convex/values'
import { hostWithPort } from '../discovery.ts'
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

export const LOCAL_LINK_PORT = 6368

export type LocalLinkSetup = {
    postOffer(
        args: { controllerId: string; offer: string },
        signal?: AbortSignal
    ): Promise<string>
    answer(args: { setupId: string }): Promise<string | null>
}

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

function unregistered(error: unknown): unknown {
    const unknownController =
        error instanceof ConvexError &&
        typeof error.data === 'object' &&
        error.data !== null &&
        error.data.code === 'unknown_controller'
    return unknownController
        ? new ApiError(
              CONTROLLER_UNREGISTERED_ERROR_CODE,
              'This Controller has not registered with Nemu’s servers yet'
          )
        : error
}

export type ConvexAuthReady = {
    ready: () => boolean
    pollMs?: number
}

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

export type OpeningDataChannel = LinkDataChannel & {
    binaryType: string
    readonly readyState: string
    addEventListener(type: 'open' | 'error', listener: () => void): void
}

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

function browserPeerConnection(): LinkPeerConnection {
    return new RTCPeerConnection({ iceServers: [] })
}

export type OpenWebRtcLinkOptions = {
    controllerId: string
    setup: LocalLinkSetup
    signal: AbortSignal
    createPeerConnection?: () => LinkPeerConnection
    answerPollMs?: number
    link?: LocalLinkOptions
}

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
    peer: LocalLinkPeer
    exchange: (offer: string) => Promise<unknown>
    signal: AbortSignal
    createPeerConnection?: () => LinkPeerConnection
}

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
    exchange: (offer: string) => Promise<unknown>
    signal: AbortSignal
    createPeerConnection?: () => LinkPeerConnection
    link?: UpdaterLinkOptions
}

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

export type OpeningWebSocket = LinkWebSocket & {
    readonly readyState: number
    addEventListener(type: 'open' | 'error', listener: () => void): void
}

const WEB_SOCKET_OPEN = 1

export function localLinkUrl(host: string): string {
    return `ws://${hostWithPort(host, LOCAL_LINK_PORT)}/link`
}

export type OpenWebSocketLinkOptions = {
    url: string
    signal: AbortSignal
    createWebSocket?: (url: string) => OpeningWebSocket
    link?: LocalLinkOptions
}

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
