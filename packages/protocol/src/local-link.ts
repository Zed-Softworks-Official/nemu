// Messages on a Local link (ADR-0044): the app's WebSocket to Core and the
// browser's WebRTC data channel carry the same JSON messages, one per
// WebSocket message or per reassembled data-channel message. Twin of Core's
// `nemu_relay::link`.

import { z } from 'zod'

import {
    pairingHandshakeReplySchema,
    pairingHandshakeSchema,
} from './local-pairing.ts'
import {
    sealedPushSchema,
    sealedRequestSchema,
    sealedResponseSchema,
} from './relay-crypto/envelope.ts'

/**
 * What an Access Client sends. Core answers a request with a response and a
 * handshake with a handshake, and drops a keepalive unanswered: it only
 * keeps an idle link from being closed.
 */
export const linkClientMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('request'), sealed: sealedRequestSchema }),
    z.strictObject({
        type: z.literal('handshake'),
        message: pairingHandshakeSchema,
    }),
    z.strictObject({ type: z.literal('keepalive') }),
])
export type LinkClientMessage = z.infer<typeof linkClientMessageSchema>

/**
 * What Core sends. A handshake reply carries no request ID: it answers the
 * oldest handshake still waiting on the link.
 */
export const linkControllerMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('response'),
        sealed: sealedResponseSchema,
    }),
    z.strictObject({
        type: z.literal('handshake'),
        message: pairingHandshakeReplySchema,
    }),
    z.strictObject({ type: z.literal('push'), sealed: sealedPushSchema }),
])
export type LinkControllerMessage = z.infer<typeof linkControllerMessageSchema>
