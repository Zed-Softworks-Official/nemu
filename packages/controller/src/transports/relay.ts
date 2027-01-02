import {
    ApiError,
    MEMBERSHIP_ENDED_ERROR_CODE,
    RELAY_DISCONNECTED_ERROR_CODE,
    RELAY_PLAN_REQUIRED_ERROR_CODE,
} from '@nemu/protocol'
import type {
    SealedPush,
    SealedRequest,
    SealedResponse,
} from '@nemu/protocol/relay-crypto'
import type { ConvexReactClient } from 'convex/react'
import type { FunctionReference } from 'convex/server'
import { z } from 'zod'
import {
    type AccessClientKeyStore,
    type AccessClientRecord,
    SignedRefusal,
} from '../access-client-keys.ts'
import { REMOTE_ACCESS_NEEDS_PLAN } from '../copy.ts'
import type { CarriedEnvelope, EnvelopeCarrier } from './carrier.ts'
import {
    EnvelopeClient,
    type EnvelopeClientOptions,
} from './envelope-client.ts'
import {
    epochFromProjection,
    readMembershipProjection,
} from './membership-projection.ts'
import {
    acknowledgeRelayResponses,
    type RelayAcknowledgeRef,
} from './relay-acknowledge.ts'

type RelayToClientDoc = {
    _id: string
    kind: 'request' | 'response' | 'push'
    sealed: SealedResponse | SealedPush
}

export type RelayApi = {
    send: FunctionReference<
        'mutation',
        'public',
        { sealed: SealedRequest },
        unknown
    >
    responses: FunctionReference<
        'query',
        'public',
        { controllerId: string; accessClientId: string; requestIds: string[] },
        RelayToClientDoc[]
    >
    acknowledge: RelayAcknowledgeRef
    membership: FunctionReference<
        'query',
        'public',
        { controllerId: string; membershipId: string },
        unknown
    >
}

type RelayMailboxOptions = {
    convex: ConvexReactClient
    api: RelayApi
    controllerId: string
    keyStore: AccessClientKeyStore
    membershipRefreshMs?: number
    connectTimeoutMs?: number
}

export type RelayTransportOptions = Omit<EnvelopeClientOptions, 'carrier'> &
    Omit<RelayMailboxOptions, 'controllerId' | 'keyStore'>

function relayDisconnected(): ApiError {
    return new ApiError(
        RELAY_DISCONNECTED_ERROR_CODE,
        'Not connected to the Relay'
    )
}

const NO_MEMBERSHIP_CODE = 'no_membership'

class RelayMailboxCarrier implements EnvelopeCarrier {
    readonly mode = 'relay' as const

    private readonly convex: ConvexReactClient
    private readonly api: RelayApi
    private readonly controllerId: string
    private readonly keyStore: AccessClientKeyStore
    private readonly membershipRefreshMs: number
    private readonly connectTimeoutMs: number
    private membershipReadAt = Number.NEGATIVE_INFINITY
    private unreportedReads = 0

    constructor(options: RelayMailboxOptions) {
        this.convex = options.convex
        this.api = options.api
        this.controllerId = options.controllerId
        this.keyStore = options.keyStore
        this.membershipRefreshMs = options.membershipRefreshMs ?? 30_000
        this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000
    }

    async open(closed: AbortSignal): Promise<void> {
        if (this.isReady()) return
        await new Promise<void>((resolve, reject) => {
            const settle = (error?: ApiError) => {
                clearTimeout(timer)
                unsubscribe()
                closed.removeEventListener('abort', onClose)
                if (error) reject(error)
                else resolve()
            }
            const onClose = () => settle(relayDisconnected())
            const timer = setTimeout(onClose, this.connectTimeoutMs)
            const unsubscribe = this.convex.subscribeToConnectionState(
                (state) => {
                    if (state.isWebSocketConnected) settle()
                }
            )
            closed.addEventListener('abort', onClose)
            if (closed.aborted) onClose()
            else if (this.isReady()) settle()
        })
    }

    isReady(): boolean {
        return this.convex.connectionState().isWebSocketConnected
    }

    notConnected(): ApiError {
        return relayDisconnected()
    }

    async current(
        record: AccessClientRecord,
        { force = false }: { force?: boolean } = {}
    ): Promise<AccessClientRecord> {
        const now = Date.now()
        if (!force && now - this.membershipReadAt < this.membershipRefreshMs) {
            return record
        }
        this.membershipReadAt = now
        const { enrollment } = record
        const projection = await readMembershipProjection(
            () =>
                this.convex.query(this.api.membership, {
                    controllerId: this.controllerId,
                    membershipId: enrollment.membershipId,
                }),
            enrollment
        )
        if (!projection) return record
        if (projection.state === 'ended') {
            throw new SignedRefusal(
                MEMBERSHIP_ENDED_ERROR_CODE,
                'This Account is no longer a Member of this Home.'
            )
        }
        const updated = epochFromProjection(enrollment, projection)
        if (!updated) return record
        const next = { keys: record.keys, enrollment: updated }
        await this.keyStore.save(next)
        return next
    }

    async send(
        record: AccessClientRecord,
        sealed: SealedRequest,
        deadline: number
    ): Promise<void> {
        try {
            await settleBy(
                this.convex.mutation(this.api.send, { sealed }),
                deadline
            )
        } catch (error) {
            const code = convexErrorCode(error)
            if (code === RELAY_PLAN_REQUIRED_ERROR_CODE) {
                throw new ApiError(code, `${REMOTE_ACCESS_NEEDS_PLAN}.`)
            }
            if (code !== NO_MEMBERSHIP_CODE) throw error
            await this.current(record, { force: true })
            throw new ApiError(
                NO_MEMBERSHIP_CODE,
                'The Relay does not route this Account to this Home yet.'
            )
        }
    }

    async read(
        accessClientId: string,
        requestIds: string[]
    ): Promise<CarriedEnvelope[]> {
        this.unreportedReads += 1
        const docs = await this.convex.query(this.api.responses, {
            controllerId: this.controllerId,
            accessClientId,
            requestIds,
        })
        return docs.map(({ _id, kind, sealed }) => ({ id: _id, kind, sealed }))
    }

    acknowledge(ids: string[]): void {
        const reads = this.unreportedReads
        this.unreportedReads = 0
        acknowledgeRelayResponses(this.convex, this.api.acknowledge, {
            messageIds: ids,
            reads,
        })
    }
}

export class RelayTransport extends EnvelopeClient {
    constructor(options: RelayTransportOptions) {
        const {
            convex,
            api,
            membershipRefreshMs,
            connectTimeoutMs,
            ...client
        } = options
        super({
            ...client,
            carrier: new RelayMailboxCarrier({
                convex,
                api,
                controllerId: client.controllerId,
                keyStore: client.keyStore,
                membershipRefreshMs,
                connectTimeoutMs,
            }),
        })
    }
}

async function settleBy(sent: Promise<unknown>, deadline: number) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        await Promise.race([
            sent,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('Relay command timed out')),
                    Math.max(0, deadline - Date.now())
                )
            }),
        ])
    } finally {
        clearTimeout(timer)
    }
}

const convexErrorSchema = z.object({ data: z.object({ code: z.string() }) })

export function convexErrorCode(error: unknown): string | null {
    const parsed = convexErrorSchema.safeParse(error)
    return parsed.success ? parsed.data.data.code : null
}
