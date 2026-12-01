// The app's Local link: a plain WebSocket to Core's `/link` route.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    localLinkUrl,
    type OpeningWebSocket,
    openWebSocketLink,
} from './local-link-open.ts'

class FakeWebSocket implements OpeningWebSocket {
    readyState = 0
    readonly sent: string[] = []
    private readonly listeners = new Map<string, Array<(e: never) => void>>()

    send(data: string): void {
        this.sent.push(data)
    }

    close(): void {
        this.readyState = 3
        this.fire('close')
    }

    addEventListener(type: string, listener: (event: never) => void): void {
        this.listeners.set(type, [
            ...(this.listeners.get(type) ?? []),
            listener,
        ])
    }

    fire(type: string, event?: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event as never)
        }
    }
}

describe("The app's Local link", () => {
    it('connects to /link on port 6368, for IPv4 and IPv6 addresses', () => {
        assert.equal(
            localLinkUrl('192.168.1.20'),
            'ws://192.168.1.20:6368/link'
        )
        assert.equal(localLinkUrl('fe80::1'), 'ws://[fe80::1]:6368/link')
    })

    it('carries handshakes as text once the socket opens', async () => {
        const socket = new FakeWebSocket()
        const urls: string[] = []
        const opening = openWebSocketLink({
            url: localLinkUrl('192.168.1.20'),
            signal: AbortSignal.timeout(1_000),
            createWebSocket: (url) => {
                urls.push(url)
                return socket
            },
        })
        socket.readyState = 1
        socket.fire('open')
        const link = await opening

        const reply = link.handshake({ type: 'startPairing' })
        await new Promise((resolve) => setTimeout(resolve, 0))
        socket.fire('message', {
            data: JSON.stringify({
                type: 'handshake',
                message: {
                    type: 'commandResult',
                    ok: false,
                    error: { code: 'claim_window_closed', message: 'closed' },
                },
            }),
        })

        assert.deepEqual(urls, ['ws://192.168.1.20:6368/link'])
        assert.deepEqual(
            socket.sent.map((text) => JSON.parse(text)),
            [{ type: 'handshake', message: { type: 'startPairing' } }]
        )
        assert.equal((await reply).type, 'commandResult')
        link.close()
    })

    it('says why the Controller could not be reached', async () => {
        const socket = new FakeWebSocket()
        const opening = openWebSocketLink({
            url: localLinkUrl('192.168.1.20'),
            signal: AbortSignal.timeout(1_000),
            createWebSocket: () => socket,
        })
        socket.fire('error')

        await assert.rejects(opening, {
            code: 'network_error',
            message:
                'Could not reach the Controller at ws://192.168.1.20:6368/link',
        })
    })
})
