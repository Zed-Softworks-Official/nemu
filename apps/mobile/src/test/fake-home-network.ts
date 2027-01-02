import {
    type OpenWebSocketLinkOptions,
    openWebSocketLink,
} from '@nemu/controller'
import {
    FakePairingController,
    type FakePairingControllerOptions,
} from '@nemu/controller/testing'
import type { IdentifyResponse, PairingHandshake } from '@nemu/protocol'
import type { SealedRequest } from '@nemu/protocol/relay-crypto'
import type { OpenLink } from '~/lib/local-link-reach'
import type { FakeRelayMailbox } from '../../../../packages/controller/src/transports/fake-relay-mailbox'

type OpeningWebSocket = ReturnType<
    NonNullable<OpenWebSocketLinkOptions['createWebSocket']>
>

export type FakeEnvelopes = FakeRelayMailbox | 'hangsUp'

type Host =
    | {
          kind: 'paired'
          name: string
          controllerId: string
          envelopes: FakeEnvelopes
      }
    | { kind: 'controller'; name: string; controller: FakePairingController }
    | { kind: 'unregistered'; name: string }
    | { kind: 'refusing'; identity: IdentifyResponse }

class FakeSocket implements OpeningWebSocket {
    readyState = 0
    private readonly listeners = new Map<
        string,
        Array<(event: { data: unknown }) => void>
    >()
    private readonly host: Host | undefined

    constructor(host: Host | undefined) {
        this.host = host
        queueMicrotask(() => {
            if (host?.kind !== 'controller' && host?.kind !== 'paired') {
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
            sealed?: SealedRequest
        }
        if (this.host?.kind === 'paired' && message.sealed) {
            void this.answer(this.host.envelopes, message.sealed)
            return
        }
        if (this.host?.kind !== 'controller' || !message.message) return
        void this.host.controller.handshake(message.message).then((reply) => {
            if (this.readyState !== 1) return
            this.fire('message', {
                data: JSON.stringify({ type: 'handshake', message: reply }),
            })
        })
    }

    private async answer(
        envelopes: FakeEnvelopes,
        sealed: SealedRequest
    ): Promise<void> {
        if (envelopes === 'hangsUp') {
            this.close()
            return
        }
        await envelopes.receive(sealed)
        const { requestId } = sealed.header
        const replies = envelopes.stored.filter(
            (stored) => stored.sealed.header.requestId === requestId
        )
        envelopes.take(replies.map((stored) => stored._id))
        for (const { kind, sealed } of replies) {
            this.fire('message', {
                data: JSON.stringify({ type: kind, sealed }),
            })
        }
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
    private readonly sockets = new Set<FakeSocket>()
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

    paired(
        name: string,
        host: string,
        controllerId: string,
        envelopes: FakeEnvelopes
    ): void {
        this.answering.set(host, {
            kind: 'paired',
            name,
            controllerId,
            envelopes,
        })
    }

    goSilent(host: string): void {
        this.answering.delete(host)
    }

    closeLinks(): void {
        for (const socket of this.sockets) socket.close()
        this.sockets.clear()
    }

    holdAnswers(): Array<() => void> {
        const { identify } = this
        const held: Array<() => void> = []
        this.identify = (baseUrl) =>
            new Promise((resolve, reject) => {
                held.push(() => identify(baseUrl).then(resolve, reject))
            })
        return held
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
            case 'paired':
                return {
                    registered: true,
                    controllerId: host.controllerId,
                    name: host.name,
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
            createWebSocket: () => {
                const socket = new FakeSocket(host)
                this.sockets.add(socket)
                return socket
            },
        })
    }
}
