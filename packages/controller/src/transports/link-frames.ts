// The frames a Local link's data channel carries, the twin of Core's
// `nemu_local_link::frame`. A message travels as one or more frames of at
// most `MAX_FRAME_BYTES`: one flag byte, then a slice of the message. `0`
// means more frames follow and `1` ends the message. An empty message is
// one frame holding only `1`. The channel is reliable and ordered.

export const MAX_FRAME_BYTES = 64 * 1024
const MAX_SLICE = MAX_FRAME_BYTES - 1
const MORE = 0
const LAST = 1

export function splitFrames(message: Uint8Array): Uint8Array<ArrayBuffer>[] {
    const count = Math.max(1, Math.ceil(message.length / MAX_SLICE))
    const frames: Uint8Array<ArrayBuffer>[] = []
    for (let index = 0; index < count; index++) {
        const slice = message.subarray(
            index * MAX_SLICE,
            (index + 1) * MAX_SLICE
        )
        const frame = new Uint8Array(slice.length + 1)
        frame[0] = index + 1 === count ? LAST : MORE
        frame.set(slice, 1)
        frames.push(frame)
    }
    return frames
}

export class FrameError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'FrameError'
    }
}

/** Joins frames back into messages of at most `maxMessageBytes`. */
export class FrameReassembler {
    private parts: Uint8Array[] = []
    private length = 0
    private readonly maxMessageBytes: number

    constructor(maxMessageBytes: number) {
        this.maxMessageBytes = maxMessageBytes
    }

    /** The whole message once `frame` ends one, else `null`. */
    push(frame: Uint8Array): Uint8Array | null {
        if (frame.length > MAX_FRAME_BYTES) {
            throw new FrameError(`a frame is over ${MAX_FRAME_BYTES} bytes`)
        }
        const flag = frame[0]
        if (flag !== MORE && flag !== LAST) {
            throw new FrameError('a frame has no known flag')
        }
        const slice = frame.subarray(1)
        if (this.length + slice.length > this.maxMessageBytes) {
            throw new FrameError(
                `a message is over ${this.maxMessageBytes} bytes`
            )
        }
        this.parts.push(slice)
        this.length += slice.length
        if (flag === MORE) return null
        const whole = new Uint8Array(this.length)
        let offset = 0
        for (const part of this.parts) {
            whole.set(part, offset)
            offset += part.length
        }
        this.parts = []
        this.length = 0
        return whole
    }
}
