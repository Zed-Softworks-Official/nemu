import type { ApiError } from '@nemu/protocol'
import type { SealedRequest } from '@nemu/protocol/relay-crypto'
import type { AccessClientRecord } from '../access-client-keys.ts'
import type { ControllerTransport } from './types.ts'

export type CarriedEnvelope = {
    id: string
    kind: 'request' | 'response' | 'push'
    sealed: unknown
}

export interface EnvelopeCarrier {
    readonly mode: ControllerTransport['mode']
    open(signal: AbortSignal): Promise<void>
    isReady(): boolean
    notConnected(): ApiError
    current(
        record: AccessClientRecord,
        options?: { force?: boolean }
    ): Promise<AccessClientRecord>
    send(
        record: AccessClientRecord,
        sealed: SealedRequest,
        deadline: number
    ): Promise<void>
    read(
        accessClientId: string,
        requestIds: string[]
    ): Promise<CarriedEnvelope[]>
    acknowledge(ids: string[]): void
    subscribe?(listener: (event: CarrierEvent) => void): () => void
}

export type CarrierEvent = 'envelope' | 'closed'
