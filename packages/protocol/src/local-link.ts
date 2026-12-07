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

export const linkClientMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('request'), sealed: sealedRequestSchema }),
    z.strictObject({
        type: z.literal('handshake'),
        message: pairingHandshakeSchema,
    }),
    z.strictObject({ type: z.literal('keepalive') }),
])
export type LinkClientMessage = z.infer<typeof linkClientMessageSchema>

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
