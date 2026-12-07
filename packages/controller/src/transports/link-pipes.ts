import { utf8Decode, utf8Encode } from '@nemu/protocol/relay-crypto'
import {
    FrameReassembler,
    MAX_FRAME_BYTES,
    splitFrames,
} from './link-frames.ts'
import type { AttachLinkPipe } from './local-link.ts'

export const MAX_LINK_MESSAGE_BYTES = 32 * 1024 * 1024

export type LinkDataChannel = {
    send(data: Uint8Array<ArrayBuffer>): void
    close(): void
    addEventListener(
        type: 'message',
        listener: (event: { data: unknown }) => void
    ): void
    addEventListener(type: 'close', listener: () => void): void
}

export type LinkWebSocket = {
    send(data: string): void
    close(): void
    addEventListener(
        type: 'message',
        listener: (event: { data: unknown }) => void
    ): void
    addEventListener(type: 'close', listener: () => void): void
}

function bytesOf(data: unknown): Uint8Array | null {
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    }
    return null
}

export function dataChannelPipe(channel: LinkDataChannel): AttachLinkPipe {
    return (events) => {
        const reassembler = new FrameReassembler(MAX_LINK_MESSAGE_BYTES)
        let open = true
        const close = () => {
            if (!open) return
            open = false
            channel.close()
            events.close()
        }
        channel.addEventListener('message', ({ data }) => {
            const frame = bytesOf(data)
            if (!frame || frame.length > MAX_FRAME_BYTES) return close()
            let whole: Uint8Array | null
            try {
                whole = reassembler.push(frame)
            } catch {
                return close()
            }
            if (!whole) return
            const text = utf8Decode(whole)
            if (text !== null) events.message(text)
        })
        channel.addEventListener('close', () => {
            if (!open) return
            open = false
            events.close()
        })
        return {
            send(text) {
                if (!open) throw new Error('The data channel closed')
                for (const frame of splitFrames(utf8Encode(text))) {
                    channel.send(frame)
                }
            },
            close,
        }
    }
}

export function webSocketPipe(socket: LinkWebSocket): AttachLinkPipe {
    return (events) => {
        let open = true
        socket.addEventListener('message', ({ data }) => {
            if (typeof data === 'string') events.message(data)
        })
        socket.addEventListener('close', () => {
            if (!open) return
            open = false
            events.close()
        })
        return {
            send(text) {
                if (!open) throw new Error('The WebSocket closed')
                socket.send(text)
            },
            close() {
                if (!open) return
                open = false
                socket.close()
                events.close()
            },
        }
    }
}
