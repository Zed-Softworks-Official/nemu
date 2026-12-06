import {
    type OpenWebSocketLinkOptions,
    openWebSocketLink,
} from '@nemu/controller'
import {
    FakePairingController,
    type FakePairingControllerOptions,
} from '@nemu/controller/testing'
import type { IdentifyResponse, PairingHandshake } from '@nemu/protocol'

import type { OpenLink } from '~/lib/local-link-reach'

type OpeningWebSocket = ReturnType<
    NonNullable<OpenWebSocketLinkOptions['createWebSocket']>
>

/** What answers at one address on the fake Home network. */
type Host =
    /** A Controller that pairs over its Local link like Core. */
    | { kind: 'controller'; name: string; controller: FakePairingController }
    /** A Controller still installing: it identifies, but has no ID yet. */
    | { kind: 'unregistered'; name: string }
    /** Answers `identify` as `identity` but refuses every Local link. */
    | { kind: 'refusing'; identity: IdentifyResponse }

/**
 * A WebSocket to one address. It opens when a Controller answers there
 * and errors otherwise, and carries pairing handshakes to that Controller
 * as Core's `/link` route does.
 */
class FakeSocket implements OpeningWebSocket {
    readyState = 0
    private readonly listeners = new Map<
        string,
        Array<(event: { data: unknown }) => void>
    >()
    private readonly controller: FakePairingController | null

    constructor(controller: FakePairingController | null) {
        this.controller = controller
        queueMicrotask(() => {
            if (!controller) {
                this.readyState = 3
                this.fire('error')
                return
            }
            this.readyState = 1
            this.fire('open')
        })
    }

    send(data: string): void {
        const message = JSON.parse(data) as {
            type: string
            message?: PairingHandshake
        }
        const controller = this.controller
        if (message.type !== 'handshake' || !message.message || !controller) {
            return
        }
        void controller.handshake(message.message).then((reply) => {
            if (this.readyState !== 1) return
            this.fire('message', {
                data: JSON.stringify({ type: 'handshake', message: reply }),
            })
        })
    }

    close(): void {
        if (this.readyState === 3) return
        this.readyState = 3
        this.fire('close')
    }

    addEventListener(
        type: string,
        listener: (event: { data: unknown }) => void
    ): void {
        this.listeners.set(type, [
            ...(this.listeners.get(type) ?? []),
            listener,
        ])
    }

    private fire(type: string, event: { data: unknown } = { data: null }) {
        for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
}

function hostOf(url: string): string {
    const match = /^[a-z]+:\/\/(\[[^\]]+\]|[^:/]+)/i.exec(url)
    return (match?.[1] ?? '').replace(/^\[(.*)\]$/, '$1')
}

/**
 * The Home network as the phone sees it: each address answers `identify`
 * over HTTP and opens the app's WebSocket Local link, or answers nothing.
 * Pairing runs on real Local links (`openWebSocketLink`) to Controllers
 * that sign and seal like Core.
 */
export class FakeHomeNetwork {
    private readonly answering = new Map<string, Host>()
    /** Every Local link URL the phone opened, in order. */
    readonly linkUrls: string[] = []

    /** Adds a Controller at `hosts`, and returns it. */
    controller(
        name: string,
        hosts: string[],
        options: FakePairingControllerOptions = {}
    ): FakePairingController {
        const controller = new FakePairingController(options)
        for (const host of hosts) {
            this.answering.set(host, { kind: 'controller', name, controller })
        }
        return controller
    }

    /** Every address something answers at, in the order added. */
    hosts(): string[] {
        return [...this.answering.keys()]
    }

    unregistered(name: string, host: string): void {
        this.answering.set(host, { kind: 'unregistered', name })
    }

    refusing(host: string, identity: IdentifyResponse): void {
        this.answering.set(host, { kind: 'refusing', identity })
    }

    /** `GET /api/identify` at `baseUrl`. */
    identify = async (baseUrl: string): Promise<IdentifyResponse> => {
        const host = this.answering.get(hostOf(baseUrl))
        if (!host) throw new Error('Network Error')
        switch (host.kind) {
            case 'controller':
                return {
                    registered: true,
                    // A restored Home answers as the backup's Controller.
                    controllerId: host.controller.answersAs,
                    name: host.name,
                    claimable: true,
                }
            case 'unregistered':
                return { registered: false, name: host.name }
            case 'refusing':
                return host.identity
        }
    }

    openLink: OpenLink = (url, signal) => {
        this.linkUrls.push(url)
        const host = this.answering.get(hostOf(url))
        return openWebSocketLink({
            url,
            signal,
            createWebSocket: () =>
                new FakeSocket(
                    host?.kind === 'controller' ? host.controller : null
                ),
        })
    }
}
