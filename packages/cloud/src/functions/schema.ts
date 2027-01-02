import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'
import {
    nextPlanValidator,
    planValidator,
    subscriptionValidator,
} from '../lib/plans'
import { trialValidator } from '../lib/trials'
import { coverageValidator, USAGE_COUNTERS } from '../lib/usage'

export default defineSchema({
    controllers: defineTable({
        controllerId: v.string(),
        publicKey: v.string(),
        name: v.string(),
        registeredAt: v.number(),
        lanIp: v.optional(v.string()),
        lanHostname: v.optional(v.string()),
        tlsCertPem: v.optional(v.string()),
        tlsExpiresAt: v.optional(v.number()),
        tlsCsrPem: v.optional(v.string()),
        tlsOrderStartedAt: v.optional(v.number()),
        legacyTlsCertPem: v.optional(v.string()),
        tlsKeyPem: v.optional(v.string()),
    }).index('by_controller_id', ['controllerId']),

    spentControllerChallenges: defineTable({
        controllerId: v.string(),
        nonce: v.string(),
        expiresAt: v.number(),
    })
        .index('by_nonce', ['nonce'])
        .index('by_expires_at', ['expiresAt']),

    membershipRoutes: defineTable({
        controllerId: v.string(),
        identityEpoch: v.number(),
        membershipId: v.string(),
        accountId: v.string(),
        state: v.union(v.literal('active'), v.literal('ended')),
        role: v.optional(v.union(v.literal('owner'), v.literal('member'))),
        sequence: v.number(),
        accessClientIds: v.array(v.string()),
        signature: v.string(),
    })
        .index('by_membership', ['controllerId', 'membershipId'])
        .index('by_controller_and_account', ['controllerId', 'accountId'])
        .index('by_account', ['accountId'])
        .index('by_controller_and_epoch', ['controllerId', 'identityEpoch']),

    invitations: defineTable({
        controllerId: v.string(),
        identityEpoch: v.number(),
        invitationId: v.string(),
        email: v.string(),
        state: v.union(
            v.literal('pending'),
            v.literal('revoked'),
            v.literal('accepted')
        ),
        sequence: v.number(),
        signature: v.string(),
    })
        .index('by_invitation', ['controllerId', 'invitationId'])
        .index('by_email_and_state', ['email', 'state']),

    relayMessages: defineTable({
        kind: v.union(
            v.literal('request'),
            v.literal('response'),
            v.literal('push')
        ),
        controllerId: v.string(),
        identityEpoch: v.number(),
        accessClientId: v.string(),
        requestId: v.string(),
        counter: v.optional(v.number()),
        expiresAt: v.optional(v.number()),
        enc: v.optional(v.string()),
        ciphertext: v.string(),
        signature: v.string(),
        deleteAt: v.number(),
    })
        .index('by_controller_and_kind', ['controllerId', 'kind'])
        .index('by_request', ['controllerId', 'accessClientId', 'requestId'])
        .index('by_delete_at', ['deleteAt']),

    setupOffers: defineTable({
        controllerId: v.string(),
        accountId: v.string(),
        accountEmail: v.optional(v.string()),
        offer: v.string(),
        answer: v.optional(v.string()),
        deleteAt: v.number(),
    })
        .index('by_controller', ['controllerId'])
        .index('by_delete_at', ['deleteAt']),

    openClaimWindows: defineTable({
        controllerId: v.string(),
        publicNetwork: v.string(),
        expiresAt: v.number(),
    })
        .index('by_controller', ['controllerId'])
        .index('by_public_network', ['publicNetwork'])
        .index('by_expires_at', ['expiresAt']),

    accountPlans: defineTable({
        accountId: v.string(),
        plan: planValidator,
        endsAt: v.optional(v.number()),
        next: v.optional(nextPlanValidator),
        subscription: v.optional(subscriptionValidator),
        eventAt: v.optional(v.number()),
        updatedAt: v.number(),
    }).index('by_account', ['accountId']),

    deletedAccounts: defineTable({
        accountId: v.string(),
        deletedAt: v.number(),
    })
        .index('by_account', ['accountId'])
        .index('by_deleted_at', ['deletedAt']),

    hostedHomes: defineTable({
        accountId: v.string(),
        controllerId: v.string(),
        rank: v.number(),
    })
        .index('by_account', ['accountId'])
        .index('by_controller', ['controllerId']),

    trials: defineTable(trialValidator).index('by_controller', [
        'controllerId',
    ]),

    cloudBackupHomes: defineTable({
        controllerId: v.string(),
        optedIn: v.boolean(),
        lapsedAt: v.optional(v.number()),
    })
        .index('by_controller', ['controllerId'])
        .index('by_lapsed_at', ['lapsedAt']),

    cloudBackups: defineTable({
        controllerId: v.string(),
        createdAt: v.number(),
        bytes: v.number(),
        platformVersion: v.string(),
        keyGeneration: v.number(),
        storageId: v.id('_storage'),
    })
        .index('by_controller_and_created_at', ['controllerId', 'createdAt'])
        .index('by_storage', ['storageId']),

    cloudBackupGrants: defineTable({
        tokenHash: v.string(),
        backupId: v.id('cloudBackups'),
        forControllerId: v.optional(v.string()),
        expiresAt: v.number(),
        usedAt: v.optional(v.number()),
    })
        .index('by_token_hash', ['tokenHash'])
        .index('by_backup', ['backupId'])
        .index('by_expires_at', ['expiresAt']),

    healthPushTokens: defineTable({
        accountId: v.string(),
        controllerId: v.string(),
        accessClientId: v.string(),
        expoPushToken: v.string(),
    })
        .index('by_controller_and_access_client', [
            'controllerId',
            'accessClientId',
        ])
        .index('by_account', ['accountId'])
        .index('by_expo_push_token', ['expoPushToken']),

    homeUsage: defineTable({
        controllerId: v.string(),
        month: v.string(),
        coverage: coverageValidator,
        ...USAGE_COUNTERS,
    })
        .index('by_controller_and_month', ['controllerId', 'month', 'coverage'])
        .index('by_month', ['month']),

    usageMonths: defineTable({
        month: v.string(),
        daysMeasured: v.array(v.number()),
    }).index('by_month', ['month']),
})
