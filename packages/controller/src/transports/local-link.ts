import {
    ApiError,
    type LinkClientMessage,
    linkControllerMessageSchema,
    NOT_CONNECTED_ERROR_CODE,
    type PairingHandshake,
    type PairingHandshakeReply,
} from '@nemu/protocol'
import type { SealedRequest } from '@nemu/protocol/relay-crypto'
import { z } from 'zod'
import type { AccessClientRecord } from '../access-client-keys.ts'
import type {
    CarriedEnvelope,
    CarrierEvent,
    EnvelopeCarrier,
} from './carrier.ts'

/** What a channel under a Local link reports: each whole message, and its end. */
export type LinkPipeEvents = {
    message(text: string): void
    close(): void
}

/** A channel that is already open: a WebSocket, or a framed data channel. */
export type LinkPipe = {
    /** Sends one whole message. Throws once the channel has closed. */
    send(text: string): void
    close(): void
}

/** Starts listening to an open channel; its events flow from this call on. */
export type AttachLinkPipe = (events: LinkPipeEvents) => LinkPipe

export type LocalLinkOptions = {
    /**
     * How often an idle link says it is still there. Core closes a link
     * that has sent it nothing for 120 s.
     */
    keepaliveMs?: number
    /** How long a pairing handshake waits for Core's reply. */
    handshakeTimeoutMs?: number
    /**
     * How long a reply or push waits to be read. Past the envelope
     * client's command timeout nobody asks for it: a late reply, or a
     * line pushed to a tail already closed.
     */
    holdMs?: number
}

/**
 * Replies and pushes held before the envelope client reads them. Past this
 * the link closes, and the client opens a new one or falls back.
 */
const MAX_HELD = 512

type Held = CarriedEnvelope & {
    accessClientId: string
    requestId: string
    heldAt: number
}

type WaitingHandshake = {
    resolve(reply: PairingHandshakeReply): void
    reject(error: unknown): void
}

const handshakeTypeSchema = z.object({ type: z.literal('handshake') })

export function linkClosed(): ApiError {
    return new ApiError(NOT_CONNECTED_ERROR_CODE, 'The Local link closed')
}

/**
 * One Local link to the Controller (ADR-0044), whatever carries it. It
 * sends sealed requests and pairing handshakes, holds the sealed responses
 * and pushes Core sends back until the envelope client reads them, and
 * keeps the link from going idle. Core answers handshakes in no particular
 * order relative to each other, and a reply names no request, so this link
 * runs one handshake at a time.
 */
export class LocalLink {
    private readonly pipe: LinkPipe
    private readonly held: Held[] = []
    private readonly listeners = new Set<(event: CarrierEvent) => void>()
    private readonly ended = new AbortController()
    private readonly handshakeTimeoutMs: number
    private readonly holdMs: number
    private waiting: WaitingHandshake | null = null
    private handshakes: Promise<unknown> = Promise.resolve()
    private readonly keepalive: ReturnType<typeof setInterval>
    private nextId = 0

    constructor(attach: AttachLinkPipe, options: LocalLinkOptions = {}) {
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000
        this.holdMs = options.holdMs ?? 60_000
        this.pipe = attach({
            message: (text) => this.receive(text),
            close: () => this.end(),
        })
        this.keepalive = setInterval(
            () => this.write({ type: 'keepalive' }),
            options.keepaliveMs ?? 30_000
        )
    }

    /** Aborted once the link has closed, from either end. */
    get closed(): AbortSignal {
        return this.ended.signal
    }

    isOpen(): boolean {
        return !this.ended.signal.aborted
    }

    close(): void {
        if (!this.isOpen()) return
        this.pipe.close()
        this.end()
    }

    /** Runs one pairing handshake once those before it are answered. */
    handshake(message: PairingHandshake): Promise<PairingHandshakeReply> {
        const run = this.handshakes.then(() => this.runHandshake(message))
        this.handshakes = run.catch(() => {})
        return run
    }

    send(sealed: SealedRequest): void {
        if (!this.isOpen()) throw linkClosed()
        this.write({ type: 'request', sealed })
    }

    read(accessClientId: string, requestIds: string[]): CarriedEnvelope[] {
        return this.held
            .filter(
                (held) =>
                    held.accessClientId === accessClientId &&
                    requestIds.includes(held.requestId)
            )
            .map(({ id, kind, sealed }) => ({ id, kind, sealed }))
    }

    take(ids: string[]): void {
        for (const id of ids) {
            const index = this.held.findIndex((held) => held.id === id)
            if (index >= 0) this.held.splice(index, 1)
        }
    }

    subscribe(listener: (event: CarrierEvent) => void): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    private runHandshake(
        message: PairingHandshake
    ): Promise<PairingHandshakeReply> {
        return new Promise((resolve, reject) => {
            if (!this.isOpen()) {
                reject(linkClosed())
                return
            }
            // A reply names no handshake, so one that comes late would
            // settle the next: the link closes instead.
            const timer = setTimeout(() => {
                this.waiting = null
                reject(new ApiError('timeout', 'The Controller did not answer'))
                this.close()
            }, this.handshakeTimeoutMs)
            this.waiting = {
                resolve: (reply) => {
                    clearTimeout(timer)
                    resolve(reply)
                },
                reject: (error) => {
                    clearTimeout(timer)
                    reject(error)
                },
            }
            this.write({ type: 'handshake', message })
        })
    }

    private write(message: LinkClientMessage): void {
        try {
            this.pipe.send(JSON.stringify(message))
        } catch {
            this.end()
        }
    }

    private receive(text: string): void {
        let raw: unknown
        try {
            raw = JSON.parse(text)
        } catch {
            return
        }
        const parsed = linkControllerMessageSchema.safeParse(raw)
        if (!parsed.success) {
            if (handshakeTypeSchema.safeParse(raw).success) {
                this.settleHandshake((waiting) =>
                    waiting.reject(
                        new ApiError(
                            'protocol_mismatch',
                            'The Controller sent a malformed pairing reply'
                        )
                    )
                )
            }
            return
        }
        const message = parsed.data
        if (message.type === 'handshake') {
            this.settleHandshake((waiting) => waiting.resolve(message.message))
            return
        }
        const { header } = message.sealed
        const now = Date.now()
        while (this.held[0] && now - this.held[0].heldAt > this.holdMs) {
            this.held.shift()
        }
        this.held.push({
            id: `link-${this.nextId++}`,
            kind: message.type,
            sealed: message.sealed,
            accessClientId: header.accessClientId,
            requestId: header.requestId,
            heldAt: now,
        })
        if (this.held.length > MAX_HELD) {
            // The reader has fallen behind: a fresh link, not a lost reply.
            this.close()
            return
        }
        this.notify('envelope')
    }

    private settleHandshake(settle: (waiting: WaitingHandshake) => void) {
        const waiting = this.waiting
        if (!waiting) return
        this.waiting = null
        settle(waiting)
    }

    private end(): void {
        if (!this.isOpen()) return
        clearInterval(this.keepalive)
        this.ended.abort()
        this.settleHandshake((waiting) => waiting.reject(linkClosed()))
        this.notify('closed')
    }

    private notify(event: CarrierEvent): void {
        for (const listener of this.listeners) listener(event)
    }
}

/** Opens a Local link, or rejects once `signal` aborts. */
export type OpenLocalLink = (signal: AbortSignal) => Promise<LocalLink>

/**
 * A Local link as a carrier for the envelope client. Every request it
 * carries arrives tagged as a Local link request, so Presence checks and
 * the Matter, Wi-Fi and Service log tail requests run on it. Core answers
 * on the link a request came in on, so a request whose link closed is
 * never answered.
 */
export class LocalLinkCarrier implements EnvelopeCarrier {
    readonly mode = 'lan' as const
    private readonly openLink: OpenLocalLink
    private link: LocalLink | null = null
    private readonly listeners = new Set<(event: CarrierEvent) => void>()

    constructor(open: OpenLocalLink) {
        this.openLink = open
    }

    async open(signal: AbortSignal): Promise<void> {
        const link = await this.openLink(signal)
        if (signal.aborted) {
            link.close()
            throw linkClosed()
        }
        this.link = link
        link.subscribe((event) => {
            for (const listener of this.listeners) listener(event)
        })
        signal.addEventListener('abort', () => link.close(), { once: true })
    }

    isReady(): boolean {
        return this.link?.isOpen() ?? false
    }

    notConnected(): ApiError {
        return linkClosed()
    }

    async current(record: AccessClientRecord): Promise<AccessClientRecord> {
        return record
    }

    async send(_record: AccessClientRecord, sealed: SealedRequest) {
        if (!this.link) throw linkClosed()
        this.link.send(sealed)
    }

    async read(
        accessClientId: string,
        requestIds: string[]
    ): Promise<CarriedEnvelope[]> {
        if (!this.link?.isOpen()) throw linkClosed()
        return this.link.read(accessClientId, requestIds)
    }

    acknowledge(ids: string[]): void {
        this.link?.take(ids)
    }

    subscribe(listener: (event: CarrierEvent) => void): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }
}
