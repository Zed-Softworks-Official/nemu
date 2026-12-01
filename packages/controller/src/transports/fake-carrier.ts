import { ApiError, NOT_CONNECTED_ERROR_CODE } from '@nemu/protocol'
import type { SealedRequest } from '@nemu/protocol/relay-crypto'
import type { CarriedEnvelope, EnvelopeCarrier } from './carrier.ts'
import { FAKE_HOME_ID, type FakeRelayMailbox } from './fake-relay-mailbox.ts'

export const MESSAGE_TOO_LARGE_ERROR_CODE = 'message_too_large'

export type FakeCarrierOptions = {
    /** The sealing Controller behind the link. */
    controller: FakeRelayMailbox
    /** The largest envelope the link carries, in UTF-8 bytes of its JSON. */
    maxMessageBytes: number
}

/**
 * A Local link for envelope client tests: it hands sealed envelopes
 * straight to the fake Controller, with no Convex in between, and refuses
 * any message larger than its maximum, as a data channel would.
 */
export class FakeCarrier implements EnvelopeCarrier {
    readonly mode = 'lan' as const
    /** Envelopes the link carried to the Controller, in order. */
    readonly sent: SealedRequest[] = []
    /** Envelopes refused for their size. */
    refused = 0
    up = true
    private readonly controller: FakeRelayMailbox
    private readonly maxMessageBytes: number

    constructor(options: FakeCarrierOptions) {
        this.controller = options.controller
        this.maxMessageBytes = options.maxMessageBytes
    }

    async open(signal: AbortSignal): Promise<void> {
        if (!this.up || signal.aborted) throw this.notConnected()
    }

    isReady(): boolean {
        return this.up
    }

    notConnected(): ApiError {
        return new ApiError(NOT_CONNECTED_ERROR_CODE, 'The Local link is down')
    }

    async current<T>(record: T): Promise<T> {
        return record
    }

    async send(_record: unknown, sealed: SealedRequest): Promise<void> {
        if (!this.up) throw this.notConnected()
        const bytes = new TextEncoder().encode(JSON.stringify(sealed)).length
        if (bytes > this.maxMessageBytes) {
            this.refused += 1
            throw new ApiError(
                MESSAGE_TOO_LARGE_ERROR_CODE,
                `${bytes} bytes is over the link's ${this.maxMessageBytes}`
            )
        }
        this.sent.push(structuredClone(sealed))
        await this.controller.receive(sealed)
    }

    async read(
        accessClientId: string,
        requestIds: string[]
    ): Promise<CarriedEnvelope[]> {
        return this.controller
            .held(FAKE_HOME_ID, accessClientId, requestIds)
            .map(({ _id, kind, sealed }) => ({ id: _id, kind, sealed }))
    }

    acknowledge(ids: string[]): void {
        this.controller.take(ids)
    }
}
