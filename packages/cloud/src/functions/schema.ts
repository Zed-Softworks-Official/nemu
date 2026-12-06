import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

export default defineSchema({
    controllers: defineTable({
        controllerId: v.string(),
        publicKey: v.string(),
        name: v.string(),
        registeredAt: v.number(),
        /**
         * Retired (ADR-0044): a LAN address, hostname and LAN certificate
         * state, kept optional only so rows written before NEM-338 still
         * match. `migrations:clearLanTlsFields` clears them and nothing
         * writes them. They leave the schema once it has run in every
         * deployment.
         */
        lanIp: v.optional(v.string()),
        lanHostname: v.optional(v.string()),
        tlsCertPem: v.optional(v.string()),
        tlsExpiresAt: v.optional(v.number()),
        tlsCsrPem: v.optional(v.string()),
        tlsOrderStartedAt: v.optional(v.number()),
        legacyTlsCertPem: v.optional(v.string()),
        tlsKeyPem: v.optional(v.string()),
    }).index('by_controller_id', ['controllerId']),

    /**
     * Challenge nonces already used by a Controller to register or to get a
     * Controller session (ADR-0009, NEM-134), kept until they expire so none
     * is used twice. Issuing a nonce stores nothing: it carries its own
     * expiry and a MAC.
     */
    spentControllerChallenges: defineTable({
        controllerId: v.string(),
        /** 32 random bytes, base64url. */
        nonce: v.string(),
        expiresAt: v.number(),
    })
        .index('by_nonce', ['nonce'])
        .index('by_expires_at', ['expiresAt']),

    /**
     * Signed Membership routing projections (ADR-0005, NEM-133): the latest
     * one per Membership, as the Controller signed it. Routing facts and the
     * role only.
     * Relay routes on these, and an Account's Homes are its active ones.
     */
    membershipRoutes: defineTable({
        controllerId: v.string(),
        identityEpoch: v.number(),
        membershipId: v.string(),
        /** The Account's identity reference (its Clerk subject). */
        accountId: v.string(),
        state: v.union(v.literal('active'), v.literal('ended')),
        /**
         * The Membership's role (NEM-462): a Home's Cloud backup entitlement
         * is the best Plan among its Owners. Optional only for rows signed
         * before projections named it; Core republishes every active
         * Membership with its role.
         */
        role: v.optional(v.union(v.literal('owner'), v.literal('member'))),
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
        .index('by_account', ['accountId'])
        .index('by_controller_and_epoch', ['controllerId', 'identityEpoch']),

    /**
     * Signed Invitation projections (ADR-0005, NEM-135): the latest one per
     * Invitation, as the Controller signed it. The Controller is the only
     * Invitation authority; Convex lists pending ones to the invitee by
     * email so their app can say "accept this at home".
     */
    invitations: defineTable({
        controllerId: v.string(),
        identityEpoch: v.number(),
        /** The Controller's pending Member ID. */
        invitationId: v.string(),
        /** Normalized: trimmed and lowercase. */
        email: v.string(),
        state: v.union(
            v.literal('pending'),
            v.literal('revoked'),
            v.literal('accepted')
        ),
        sequence: v.number(),
        /** The Controller's Ed25519 signature, base64url. */
        signature: v.string(),
    })
        .index('by_invitation', ['controllerId', 'invitationId'])
        .index('by_email_and_state', ['email', 'state']),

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

    /**
     * Connection-setup mailbox (ADR-0044): an Account's Local link offer for
     * one Controller, and that Controller's signed answer. Short-lived
     * traffic metadata; Convex never parses either side.
     */
    setupOffers: defineTable({
        controllerId: v.string(),
        /** The poster's identity reference (its Clerk subject). */
        accountId: v.string(),
        /**
         * The poster's normalized email from its verified identity, which
         * Core matches against an Invitation that names only an email.
         */
        accountEmail: v.optional(v.string()),
        offer: v.string(),
        answer: v.optional(v.string()),
        deleteAt: v.number(),
    })
        .index('by_controller', ['controllerId'])
        .index('by_delete_at', ['deleteAt']),

    /**
     * Controllers whose Claim window is open (ADR-0044), with the public
     * network they reach Convex from, so a browser on that network can list
     * them. A row exists only while the window is open.
     */
    openClaimWindows: defineTable({
        controllerId: v.string(),
        /** An IPv4 address, or an IPv6 address's /64 prefix. */
        publicNetwork: v.string(),
        expiresAt: v.number(),
    })
        .index('by_controller', ['controllerId'])
        .index('by_public_network', ['publicNetwork'])
        .index('by_expires_at', ['expiresAt']),
})
