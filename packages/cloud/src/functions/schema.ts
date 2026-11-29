import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

export default defineSchema({
    controllers: defineTable({
        controllerId: v.string(),
        publicKey: v.string(),
        name: v.string(),
        registeredAt: v.number(),
        lanIp: v.optional(v.string()),
        lanHostname: v.optional(v.string()),
        tlsCertPem: v.optional(v.string()),
        tlsKeyPem: v.optional(v.string()),
        tlsExpiresAt: v.optional(v.number()),
    }).index('by_controller_id', ['controllerId']),

    /**
     * Single-use nonces a Controller signs to register or to get a
     * Controller session (ADR-0009, NEM-134). Spent on first use.
     */
    controllerChallenges: defineTable({
        controllerId: v.string(),
        /** 32 random bytes, base64url. */
        nonce: v.string(),
        expiresAt: v.number(),
    })
        .index('by_nonce', ['nonce'])
        .index('by_expires_at', ['expiresAt']),

    acmeAccounts: defineTable({
        directoryUrl: v.string(),
        accountKeyPem: v.string(),
    }).index('by_directory', ['directoryUrl']),

    pairings: defineTable({
        userId: v.string(),
        controllerId: v.string(),
        createdAt: v.number(),
        role: v.optional(v.union(v.literal('owner'), v.literal('member'))),
    })
        .index('by_user', ['userId'])
        .index('by_user_and_controller', ['userId', 'controllerId'])
        .index('by_controller', ['controllerId']),

    /**
     * Signed Membership routing projections (ADR-0005, NEM-133): the latest
     * one per Membership, as the Controller signed it. Routing facts only.
     * Relay routes on these, not on `pairings`.
     */
    membershipRoutes: defineTable({
        controllerId: v.string(),
        identityEpoch: v.number(),
        membershipId: v.string(),
        /** The Account's identity reference (its Clerk subject). */
        accountId: v.string(),
        state: v.union(v.literal('active'), v.literal('ended')),
        sequence: v.number(),
        /**
         * The Membership's Access Clients, which alone may use Relay for
         * this Account. Access Client IDs already cross Convex in every
         * envelope header; this binds them to the Account that posts them.
         */
        accessClientIds: v.array(v.string()),
        /** The Controller's Ed25519 signature, base64url. */
        signature: v.string(),
    })
        .index('by_membership', ['controllerId', 'membershipId'])
        .index('by_controller_and_account', ['controllerId', 'accountId'])
        .index('by_controller_and_epoch', ['controllerId', 'identityEpoch']),

    invites: defineTable({
        controllerId: v.string(),
        email: v.string(),
        invitedByUserId: v.string(),
        createdAt: v.number(),
    })
        .index('by_email', ['email'])
        .index('by_controller_and_email', ['controllerId', 'email']),

    /**
     * Relay mailbox (ADR-0001). Each row is a sealed envelope's clear header
     * plus its opaque sealed parts, and nothing else: Convex never sees an
     * action, a result or authorization material.
     */
    relayMessages: defineTable({
        kind: v.union(
            v.literal('request'),
            v.literal('response'),
            v.literal('push')
        ),
        // Clear header, signed by the sender and bound to the ciphertext.
        controllerId: v.string(),
        identityEpoch: v.number(),
        accessClientId: v.string(),
        requestId: v.string(),
        /** Requests and pushes only. */
        counter: v.optional(v.number()),
        /** Requests only: the sender's signed expiry, in ms. */
        expiresAt: v.optional(v.number()),
        // Opaque sealed parts (base64url). Never parsed or logged.
        /** Requests only: the HPKE encapsulated key. */
        enc: v.optional(v.string()),
        ciphertext: v.string(),
        signature: v.string(),
        /** Mailbox bookkeeping: when Convex drops the row, in ms. */
        deleteAt: v.number(),
    })
        .index('by_controller_and_kind', ['controllerId', 'kind'])
        .index('by_request', ['controllerId', 'accessClientId', 'requestId'])
        .index('by_delete_at', ['deleteAt']),
})
