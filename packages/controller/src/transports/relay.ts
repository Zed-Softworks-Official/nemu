import {
    ApiError,
    MEMBERSHIP_ENDED_ERROR_CODE,
    RELAY_DISCONNECTED_ERROR_CODE,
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

/**
 * A response or push in the mailbox, as `relay:responses` returns it. Its
 * `kind` shares the mailbox's validator, so the type allows `request`.
 */
type RelayToClientDoc = {
    _id: string
    kind: 'request' | 'response' | 'push'
    sealed: SealedResponse | SealedPush
}

/** The Convex Relay functions (NEM-128): sealed envelopes only. */
export type RelayApi = {
    // Return type is intentionally loose so generated Convex Id<"relayMessages">
    // (and similar) assign without casts at the app boundary.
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
    /**
     * The caller's signed Membership routing projection (NEM-133). Never
     * trusted as returned: the transport verifies it against the pinned
     * Controller key.
     */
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
    /**
     * How long a read of the signed Membership routing projection stays
     * fresh before a request re-reads it. A send Convex refuses for want of
     * an active Membership always re-reads it.
     */
    membershipRefreshMs?: number
    /** How long `connect()` waits for Convex to be reachable. */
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

/** Convex refuses `relay:send` with this when the projection is not active. */
const NO_MEMBERSHIP_CODE = 'no_membership'

/**
 * The Relay as a carrier: Convex mailbox functions that hold sealed
 * envelopes (ADR-0001). Convex sees only the clear header. Its routing
 * rests on the signed Membership routing projection, which this carrier
 * reads and applies once it verifies against the pinned Controller key.
 */
class RelayMailboxCarrier implements EnvelopeCarrier {
    readonly mode = 'relay' as const

    private readonly convex: ConvexReactClient
    private readonly api: RelayApi
    private readonly controllerId: string
    private readonly keyStore: AccessClientKeyStore
    private readonly membershipRefreshMs: number
    private readonly connectTimeoutMs: number
    /** When the projection was last read, in ms; never at first. */
    private membershipReadAt = Number.NEGATIVE_INFINITY

    constructor(options: RelayMailboxOptions) {
        this.convex = options.convex
        this.api = options.api
        this.controllerId = options.controllerId
        this.keyStore = options.keyStore
        this.membershipRefreshMs = options.membershipRefreshMs ?? 30_000
        this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000
    }

    /**
     * Resolves once Convex's socket is up. Convex queues work while offline,
     * so without this a phone with no network would report Relay as connected.
     */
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

    /**
     * Reads the signed Membership routing projection and applies what it
     * says once it verifies against the pinned Controller key: a newer
     * identity epoch is saved, an ended Membership throws
     * `membership_ended`. Anything unverifiable changes nothing.
     */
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

    /** Sends a sealed request, explaining a refusal for want of a Membership. */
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
            if (convexErrorCode(error) !== NO_MEMBERSHIP_CODE) throw error
            // Convex says this Account has no active Membership here. Only
            // the Controller's signature can say it ended.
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
        const docs = await this.convex.query(this.api.responses, {
            controllerId: this.controllerId,
            accessClientId,
            requestIds,
        })
        return docs.map(({ _id, kind, sealed }) => ({ id: _id, kind, sealed }))
    }

    acknowledge(ids: string[]): void {
        acknowledgeRelayResponses(this.convex, this.api.acknowledge, ids)
    }
}

/**
 * The envelope client over the Relay mailbox. It has no way to send a
 * Matter pairing code or Wi-Fi credentials (ADR-0034's interim limit,
 * until NEM-98). Capability snapshots use the same messages as LAN.
 */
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

/** Stops waiting for a send that Convex is holding. */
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

/** The `code` a ConvexError carries in its data, if any. */
function convexErrorCode(error: unknown): string | null {
    const parsed = convexErrorSchema.safeParse(error)
    return parsed.success ? parsed.data.data.code : null
}
