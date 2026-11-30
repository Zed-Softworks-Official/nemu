import { v } from 'convex/values'
import { authedQuery } from '../lib/customFunctions'
import { normalizeEmail } from '../lib/email'
import { pendingInvitationsFor, publishInvitation } from '../lib/invitations'
import { internalMutation } from './_generated/server'

// Invitations (NEM-135). The Controller is the only Invitation authority:
// Owners invite and revoke through the Controller's `inviteMember` and
// `removeMember`, over LAN or Relay, and an invitee accepts at home. Convex
// only lists what the Controller signed.

/** The caller's pending Invitations, found by their Account's email. */
export const listMine = authedQuery({
    args: {},
    returns: v.array(
        v.object({
            controllerId: v.string(),
            invitationId: v.string(),
            homeName: v.string(),
            lanHostname: v.optional(v.string()),
        })
    ),
    handler: async (ctx) => {
        const email = normalizeEmail(ctx.identity.email)
        if (!email) return []
        return await pendingInvitationsFor(ctx, email)
    },
})

/**
 * The Controller publishes a signed Invitation projection from its outbox.
 * The HTTP route has checked the Controller session; the signature, against
 * the Controller's registered key, is the gate.
 */
export const publishInternal = internalMutation({
    args: {
        controllerId: v.string(),
        signed: v.any(),
    },
    returns: v.union(v.literal('stored'), v.literal('stale')),
    handler: async (ctx, args) => {
        return await publishInvitation(ctx, args.signed, args.controllerId)
    },
})
