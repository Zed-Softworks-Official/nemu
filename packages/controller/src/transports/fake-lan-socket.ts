import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

export type Message = Record<string, unknown>

/**
 * Core's LAN WebSocket, as far as transport tests need it: it hands each client
 * message to `answer` and sends back what that returns.
 */
export class FakeSocketServer {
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
