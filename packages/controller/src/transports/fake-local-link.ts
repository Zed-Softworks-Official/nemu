import {
    type LanUpdateStatus,
    type LinkClientMessage,
    linkClientMessageSchema,
} from '@nemu/protocol'
import {
    ed25519PublicKey,
    ed25519Signer,
    type LocalLinkAnswer,
    signLocalLinkAnswer,
} from '@nemu/protocol/relay-crypto'
import type { FakePairingController } from '../fake-pairing-controller.ts'
import type { FakeRelayMailbox } from './fake-relay-mailbox.ts'
import { MAX_FRAME_BYTES } from './link-frames.ts'
import { dataChannelPipe } from './link-pipes.ts'
import type { LinkPipe } from './local-link.ts'
import type {
    LinkPeerConnection,
    OpeningDataChannel,
} from './local-link-open.ts'

type Listener = (event: { data: unknown }) => void

/**
 * One end of an in-memory data channel. Like a browser's, it refuses any
 * message larger than its maximum and delivers the rest in order. An end
 * made alone stays `connecting` until a Controller attaches to it.
 */
export class FakeDataChannel implements OpeningDataChannel {
    peer: FakeDataChannel | null = null
    binaryType = 'blob'
    readyState: 'connecting' | 'open' | 'closed' = 'connecting'
    /** The largest message sent from this end, in bytes. */
    largest = 0
    /** Messages refused for their size. */
    refused = 0
    readonly maxMessageBytes: number
    private readonly listeners = {
        message: [] as Listener[],
        open: [] as Array<() => void>,
        error: [] as Array<() => void>,
        close: [] as Array<() => void>,
    }

    constructor(maxMessageBytes: number) {
        this.maxMessageBytes = maxMessageBytes
    }

    /** Joins two ends into one open channel. */
    static join(a: FakeDataChannel, b: FakeDataChannel): void {
        a.peer = b
        b.peer = a
        for (const end of [a, b]) {
            end.readyState = 'open'
            queueMicrotask(() => {
                for (const listener of end.listeners.open) listener()
            })
        }
    }

    send(data: Uint8Array<ArrayBuffer>): void {
        if (this.readyState !== 'open') throw new Error('InvalidStateError')
        if (data.byteLength > this.maxMessageBytes) {
            this.refused += 1
            throw new Error('OperationError: message too large')
        }
        this.largest = Math.max(this.largest, data.byteLength)
        const copy = data.slice().buffer
        const peer = this.peer
        queueMicrotask(() => {
            if (peer?.readyState !== 'open') return
            for (const listener of peer.listeners.message) {
                listener({ data: copy })
            }
        })
    }

    close(): void {
        for (const end of [this, this.peer]) {
            if (!end || end.readyState === 'closed') continue
            end.readyState = 'closed'
            queueMicrotask(() => {
                for (const listener of end.listeners.close) listener()
            })
        }
    }

    addEventListener(type: 'message', listener: Listener): void
    addEventListener(
        type: 'open' | 'error' | 'close',
        listener: () => void
    ): void
    addEventListener(
        type: 'message' | 'open' | 'error' | 'close',
        listener: Listener
    ): void {
        if (type === 'message') this.listeners.message.push(listener)
        else this.listeners[type].push(() => listener({ data: undefined }))
    }
}

/** What a fake peer connection opens its data channel to. */
export type FakeLinkEndpoint = {
    readonly maxMessageBytes: number
    attach(client: FakeDataChannel): void
}

/**
 * A browser's peer connection to a fake Core or Updater: its offer is never
 * parsed, and once it takes an answer its data channel opens to `core`, if
 * it can be reached.
 */
export class FakePeerConnection implements LinkPeerConnection {
    localDescription: { sdp: string } | null = null
    readonly iceGatheringState = 'complete'
    remoteAnswer: string | null = null
    closed = false
    private channel: FakeDataChannel | null = null
    private readonly core: FakeLinkEndpoint

    constructor(core: FakeLinkEndpoint) {
        this.core = core
    }

    createDataChannel(): FakeDataChannel {
        this.channel = new FakeDataChannel(this.core.maxMessageBytes)
        return this.channel
    }

    async createOffer(): Promise<{ type: RTCSdpType; sdp: string }> {
        return {
            type: 'offer',
            sdp: `v=0\r\no=- ${crypto.randomUUID()} 2 IN IP4 127.0.0.1\r\n`,
        }
    }

    async setLocalDescription(description: { sdp?: string }): Promise<void> {
        this.localDescription = { sdp: description.sdp ?? '' }
    }

    addEventListener(): void {}

    async setRemoteDescription(description: { sdp: string }): Promise<void> {
        this.remoteAnswer = description.sdp
        if (this.channel) this.core.attach(this.channel)
    }

    close(): void {
        this.closed = true
        this.channel?.close()
    }
}

export type FakeLinkControllerOptions = {
    /** The sealing Controller that answers requests and sends pushes. */
    envelopes?: FakeRelayMailbox
    /** The Controller that answers pairing handshakes. */
    pairing?: FakePairingController
    /** The largest data-channel message either end sends. Default 64 KB. */
    maxMessageBytes?: number
}

/** Core's side of one link. */
class FakeLinkEnd {
    readonly requestIds = new Set<string>()
    readonly pipe: LinkPipe
    private readonly controller: FakeLinkController

    constructor(controller: FakeLinkController, channel: FakeDataChannel) {
        this.controller = controller
        this.pipe = dataChannelPipe(channel)({
            message: (text) => void this.receive(text),
            close: () => controller.forget(this),
        })
    }

    async receive(text: string): Promise<void> {
        const parsed = linkClientMessageSchema.safeParse(JSON.parse(text))
        if (!parsed.success) return
        const message = parsed.data
        this.controller.received.push(message)
        switch (message.type) {
            case 'keepalive':
                return
            case 'handshake': {
                const pairing = this.controller.pairing
                if (!pairing) return
                const reply = await pairing.handshake(message.message)
                this.send({ type: 'handshake', message: reply })
                return
            }
            case 'request': {
                this.requestIds.add(message.sealed.header.requestId)
                await this.controller.envelopes?.receive(message.sealed)
                this.flush()
                return
            }
            default: {
                const _exhaustive: never = message
                return _exhaustive
            }
        }
    }

    /** Sends the replies and pushes held for this link's requests. */
    flush(): void {
        const envelopes = this.controller.envelopes
        if (!envelopes) return
        const mine = envelopes.stored.filter((stored) =>
            this.requestIds.has(stored.sealed.header.requestId)
        )
        envelopes.take(mine.map((stored) => stored._id))
        for (const stored of mine) {
            this.send({ type: stored.kind, sealed: stored.sealed })
        }
    }

    private send(message: unknown): void {
        try {
            this.pipe.send(JSON.stringify(message))
        } catch {
            // The link closed; Core drops what it could not send.
        }
    }
}

/**
 * Core's Local link endpoint for tests: each `connect` opens one data
 * channel with a maximum message size, framed and reassembled as Core does.
 * Requests go to the sealing Controller of `envelopes`, which answers on
 * the link they came in on, as do the pushes of watches registered there;
 * handshakes go to `pairing`.
 */
export class FakeLinkController {
    readonly envelopes: FakeRelayMailbox | undefined
    readonly pairing: FakePairingController | undefined
    readonly maxMessageBytes: number
    /** Every message a client sent on any link, in order. */
    readonly received: LinkClientMessage[] = []
    /** The client ends of every channel opened, in order. */
    readonly channels: FakeDataChannel[] = []
    /** Whether a link can open: the client is on the Home network. */
    reachable = true
    private readonly ends = new Set<FakeLinkEnd>()

    constructor(options: FakeLinkControllerOptions) {
        this.envelopes = options.envelopes
        this.pairing = options.pairing
        this.maxMessageBytes = options.maxMessageBytes ?? MAX_FRAME_BYTES
        options.envelopes?.onStored(() => {
            for (const end of this.ends) end.flush()
        })
    }

    /** Links open now. */
    get open(): number {
        return this.ends.size
    }

    /** Opens a link and returns the client's end of its data channel. */
    connect(): FakeDataChannel {
        if (!this.reachable) throw new Error('No route to the Controller')
        const client = new FakeDataChannel(this.maxMessageBytes)
        this.attach(client)
        return client
    }

    /**
     * Opens `client`'s channel, as Core does once the browser takes its
     * answer. An unreachable Controller leaves it connecting forever.
     */
    attach(client: FakeDataChannel): void {
        if (!this.reachable) return
        const core = new FakeDataChannel(this.maxMessageBytes)
        FakeDataChannel.join(client, core)
        this.channels.push(client)
        this.ends.add(new FakeLinkEnd(this, core))
    }

    /** Core closes every link, as its idle close or a restart does. */
    closeLinks(): void {
        for (const end of [...this.ends]) end.pipe.close()
    }

    /** @internal */
    forget(end: FakeLinkEnd): void {
        this.ends.delete(end)
    }
}

/**
 * The Updater's link endpoint for tests: each link answers
 * `{"type":"status","read":n}` with `status` and the same `read`, as the
 * Updater does.
 */
export class FakeUpdater implements FakeLinkEndpoint {
    status: LanUpdateStatus = {
        updating: false,
        kind: null,
        step: null,
        stepProgress: null,
    }
    /** Whether a link can open: the Updater is running. */
    reachable = true
    /** Links opened so far. */
    opened = 0
    /** How long to hold the answer to each next status read, in order. */
    readonly replyDelaysMs: number[] = []
    readonly maxMessageBytes = MAX_FRAME_BYTES
    private readonly ends = new Set<LinkPipe>()

    /** Links open now. */
    get open(): number {
        return this.ends.size
    }

    attach(client: FakeDataChannel): void {
        if (!this.reachable) return
        const end = new FakeDataChannel(this.maxMessageBytes)
        FakeDataChannel.join(client, end)
        this.opened += 1
        const pipe = dataChannelPipe(end)({
            message: (text) => {
                const read = JSON.parse(text)
                if (read.type !== 'status') return
                const reply = JSON.stringify({
                    read: read.read,
                    ...this.status,
                })
                const delay = this.replyDelaysMs.shift() ?? 0
                if (delay === 0) return pipe.send(reply)
                setTimeout(() => {
                    try {
                        pipe.send(reply)
                    } catch {}
                }, delay)
            },
            close: () => this.ends.delete(pipe),
        })
        this.ends.add(pipe)
    }

    /** The Updater exits to restart, which closes every link. */
    exit(): void {
        for (const end of [...this.ends]) end.close()
    }
}

/**
 * The Convex setup mailbox with Core picking up offers: each offer is
 * answered by `link` with an answer signed by `signingSecret`, the
 * Controller identity key, or by another key when `impostor` is set.
 */
export class FakeLinkSetup {
    readonly offers: Array<{ controllerId: string; offer: string }> = []
    impostor = false
    private readonly controllerId: string
    private readonly signingSecret: Uint8Array
    private readonly answers = new Map<string, string>()

    constructor(options: { controllerId: string; signingSecret: Uint8Array }) {
        this.controllerId = options.controllerId
        this.signingSecret = options.signingSecret
    }

    async postOffer(args: {
        controllerId: string
        offer: string
    }): Promise<string> {
        this.offers.push(args)
        const setupId = `setup-${this.offers.length}`
        if (args.controllerId !== this.controllerId) return setupId
        const secret = this.impostor
            ? new Uint8Array(32).fill(9)
            : this.signingSecret
        const fingerprint = `sha-256 ${'AB:'.repeat(31)}AB`
        const answer: LocalLinkAnswer = {
            peer: 'core',
            controllerId: this.controllerId,
            publicKey: ed25519PublicKey(secret),
            offer: args.offer,
            answer: `v=0\r\na=fingerprint:${fingerprint}\r\n`,
            fingerprint,
        }
        const signed = await signLocalLinkAnswer(ed25519Signer(secret), answer)
        this.answers.set(setupId, JSON.stringify(signed))
        return setupId
    }

    async answer(args: { setupId: string }): Promise<string | null> {
        return this.answers.get(args.setupId) ?? null
    }
}
