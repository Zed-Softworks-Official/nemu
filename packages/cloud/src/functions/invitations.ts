import { v } from 'convex/values'
import { authedQuery } from '../lib/customFunctions'
import { normalizeEmail } from '../lib/email'
import { pendingInvitationsFor, publishInvitation } from '../lib/invitations'
import { internalMutation } from './_generated/server'

export const listMine = authedQuery({
    args: {},
    returns: v.array(
        v.object({
            controllerId: v.string(),
            invitationId: v.string(),
            homeName: v.string(),
        })
    ),
    handler: async (ctx) => {
        const email = normalizeEmail(ctx.identity.email)
        if (!email) return []
        return await pendingInvitationsFor(ctx, email)
    },
})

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
