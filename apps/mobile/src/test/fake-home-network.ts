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

type Host =
    | { kind: 'controller'; name: string; controller: FakePairingController }
    | { kind: 'unregistered'; name: string }
    | { kind: 'refusing'; identity: IdentifyResponse }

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

export class FakeHomeNetwork {
    private readonly answering = new Map<string, Host>()
    readonly linkUrls: string[] = []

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

    hosts(): string[] {
        return [...this.answering.keys()]
    }

    unregistered(name: string, host: string): void {
        this.answering.set(host, { kind: 'unregistered', name })
    }

    refusing(host: string, identity: IdentifyResponse): void {
        this.answering.set(host, { kind: 'refusing', identity })
    }

    identify = async (baseUrl: string): Promise<IdentifyResponse> => {
        const host = this.answering.get(hostOf(baseUrl))
        if (!host) throw new Error('Network Error')
        switch (host.kind) {
            case 'controller':
                return {
                    registered: true,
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
