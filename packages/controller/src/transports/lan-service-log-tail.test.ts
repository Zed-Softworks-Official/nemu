import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { ApiError, type ServiceLogTailEndReason } from '@nemu/protocol'
import { LanTransport } from './lan.ts'
import type { ServiceLogTailListener } from './types.ts'

type Message = Record<string, unknown>

/**
 * Core's LAN WebSocket, as far as a tail needs it: it hands each client
 * message to `answer` and sends back what that returns.
 */
class FakeSocketServer {
    readonly received: Message[] = []
    answer: (message: Message) => Message[] = () => []
    private readonly server: Server
    private readonly sockets = new Set<Socket>()

    constructor() {
        this.server = createServer((_, res) => res.writeHead(404).end())
        this.server.on('upgrade', (req, socket: Socket) => {
            const accept = createHash('sha1')
                .update(
                    `${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
                )
                .digest('base64')
            socket.write(
                'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
                    `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
            )
            this.sockets.add(socket)
            let buffered = Buffer.alloc(0)
            socket.on('data', (chunk: Buffer) => {
                buffered = Buffer.concat([buffered, chunk])
                for (;;) {
                    const frame = readClientFrame(buffered)
                    if (!frame) break
                    buffered = buffered.subarray(frame.length)
                    if (frame.opcode !== 1) continue
                    const message = JSON.parse(frame.text) as Message
                    this.received.push(message)
                    for (const reply of this.answer(message)) {
                        this.send(reply)
                    }
                }
            })
            socket.on('close', () => this.sockets.delete(socket))
        })
    }

    async listen(): Promise<string> {
        await new Promise<void>((resolve) =>
            this.server.listen(0, '127.0.0.1', resolve)
        )
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    }

    send(message: Message): void {
        const payload = Buffer.from(JSON.stringify(message))
        assert.ok(payload.length < 0x10000, 'frames under 64 KiB only')
        const header =
            payload.length < 126
                ? Buffer.from([0x81, payload.length])
                : Buffer.from([
                      0x81,
                      126,
                      payload.length >> 8,
                      payload.length & 0xff,
                  ])
        for (const socket of this.sockets) {
            socket.write(Buffer.concat([header, payload]))
        }
    }

    /** The LAN connection drops without a close handshake. */
    dropConnections(): void {
        for (const socket of this.sockets) socket.destroy()
    }

    close(): void {
        this.dropConnections()
        this.server.close()
    }
}

/** One masked client frame at the start of `bytes`, if it has arrived. */
function readClientFrame(
    bytes: Buffer
): { opcode: number; text: string; length: number } | null {
    if (bytes.length < 2) return null
    const opcode = bytes.readUInt8(0) & 0x0f
    let length = bytes.readUInt8(1) & 0x7f
    let offset = 2
    if (length === 126) {
        if (bytes.length < 4) return null
        length = bytes.readUInt16BE(2)
        offset = 4
    }
    if (bytes.length < offset + 4 + length) return null
    const mask = bytes.subarray(offset, offset + 4)
    const payload = Buffer.from(
        bytes
            .subarray(offset + 4, offset + 4 + length)
            .map((byte, i) => byte ^ mask.readUInt8(i % 4))
    )
    return {
        opcode,
        text: payload.toString('utf8'),
        length: offset + 4 + length,
    }
}

function watching() {
    const seen = {
        lines: [] as string[],
        ended: [] as ServiceLogTailEndReason[],
    }
    const listener: ServiceLogTailListener = {
        onLine: (line) => seen.lines.push(line),
        onEnd: (reason) => seen.ended.push(reason),
    }
    return { seen, listener }
}

async function until(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (condition()) return
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.fail('condition never held')
}

let core: FakeSocketServer
let transport: LanTransport

beforeEach(async () => {
    core = new FakeSocketServer()
    transport = new LanTransport({
        baseUrl: await core.listen(),
        reconnectBaseMs: 60_000,
    })
    await transport.connect()
})

afterEach(() => {
    transport.disconnect()
    core.close()
})

const started = (requestId: unknown, lines: string[]) => ({
    type: 'serviceLogTailStarted',
    requestId,
    lines,
    truncated: false,
})

describe('LanTransport Service log tail', () => {
    it('starts with the snapshot, appends lines, and ends when closed', async () => {
        core.answer = (message) =>
            message.type === 'tailServiceLog'
                ? [started(message.requestId, ['core started'])]
                : []
        const { seen, listener } = watching()

        const tail = await transport.tailServiceLog(
            { service: 'core', since: '2026-11-30T10:00:00Z' },
            listener
        )
        const requestId = core.received[0]?.requestId
        core.send({ type: 'serviceLogLine', requestId, line: 'device joined' })
        await until(() => seen.lines.length === 1)
        tail.close()
        await until(() => core.received.length === 2)

        assert.deepEqual(tail.snapshot, {
            lines: ['core started'],
            truncated: false,
        })
        assert.deepEqual(seen, { lines: ['device joined'], ended: ['closed'] })
        assert.deepEqual(core.received, [
            {
                type: 'tailServiceLog',
                requestId,
                service: 'core',
                since: '2026-11-30T10:00:00Z',
            },
            { type: 'endServiceLogTail', requestId },
        ])
    })

    it('reports the end Core sends', async () => {
        core.answer = (message) =>
            message.type === 'tailServiceLog'
                ? [
                      started(message.requestId, []),
                      {
                          type: 'serviceLogTailEnded',
                          requestId: message.requestId,
                          reason: 'idle',
                      },
                  ]
                : []
        const { seen, listener } = watching()

        await transport.tailServiceLog({ service: 'matter' }, listener)
        await until(() => seen.ended.length === 1)

        assert.deepEqual(seen.ended, ['idle'])
    })

    it('ends with "LAN lost" when the WebSocket drops', async () => {
        core.answer = (message) =>
            message.type === 'tailServiceLog'
                ? [started(message.requestId, [])]
                : []
        const { seen, listener } = watching()
        await transport.tailServiceLog({ service: 'zigbee' }, listener)

        core.dropConnections()
        await until(() => seen.ended.length === 1)

        assert.deepEqual(seen, { lines: [], ended: ['lanLost'] })
    })

    it('rejects a refused tail with its code', async () => {
        core.answer = (message) => [
            {
                type: 'commandResult',
                requestId: message.requestId,
                ok: false,
                error: {
                    code: 'tail_limit_reached',
                    message: 'Close one first.',
                },
            },
        ]

        await assert.rejects(
            transport.tailServiceLog({ service: 'core' }, watching().listener),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'tail_limit_reached'
        )
    })
})
