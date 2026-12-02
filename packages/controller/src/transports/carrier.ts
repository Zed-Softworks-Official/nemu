import type { ApiError } from '@nemu/protocol'
import type { SealedRequest } from '@nemu/protocol/relay-crypto'
import type { AccessClientRecord } from '../access-client-keys.ts'
import type { ControllerTransport } from './types.ts'

/**
 * A reply or push a carrier holds for this Access Client, still sealed.
 * The envelope client opens it; a carrier never reads inside.
 */
export type CarriedEnvelope = {
    id: string
    kind: 'request' | 'response' | 'push'
    sealed: unknown
}

/**
 * One way to move sealed envelopes between an Access Client and its
 * Controller: the Relay mailbox, or a Local link. It sees only sealed
 * bytes and the clear header, so the envelope client's security never
 * depends on it.
 */
export interface EnvelopeCarrier {
    readonly mode: ControllerTransport['mode']
    /** Resolves once envelopes can cross; rejects once `signal` aborts. */
    open(signal: AbortSignal): Promise<void>
    /**
     * Whether a request sent now leaves at once. A write is refused
     * otherwise instead of being held and sent later (ADR-0015).
     */
    isReady(): boolean
    /** The error a request gets while the carrier is down. */
    notConnected(): ApiError
    /**
     * The Access Client record to address the next request with. The
     * Relay re-reads the signed Membership routing projection when `force`
     * is set or its last read went stale.
     */
    current(
        record: AccessClientRecord,
        options?: { force?: boolean }
    ): Promise<AccessClientRecord>
    /** Rejects if the envelope did not leave by `deadline`. */
    send(
        record: AccessClientRecord,
        sealed: SealedRequest,
        deadline: number
    ): Promise<void>
    /** Envelopes held for any of `requestIds`, replies and pushes alike. */
    read(
        accessClientId: string,
        requestIds: string[]
    ): Promise<CarriedEnvelope[]>
    /** Drops envelopes already read, applied or not. */
    acknowledge(ids: string[]): void
    /**
     * A carrier that hands envelopes over as they arrive calls `listener`
     * with `envelope` then, so replies and pushes are read without waiting
     * for the next poll, and with `closed` once nothing more can arrive. A
     * carrier without it is only polled.
     */
    subscribe?(listener: (event: CarrierEvent) => void): () => void
}

export type CarrierEvent = 'envelope' | 'closed'
