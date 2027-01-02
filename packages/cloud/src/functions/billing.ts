import { v } from 'convex/values'
import { authedAction } from '../lib/customFunctions'
import { codedError } from '../lib/errors'

const offer = {
    plan: v.union(v.literal('supporter'), v.literal('whale')),
    interval: v.union(v.literal('month'), v.literal('annual')),
}

const page = v.object({ url: v.string() })

export const checkout = authedAction({
    args: { ...offer, returnTo: v.string() },
    returns: page,
    handler: async (): Promise<{ url: string }> => {
        throw codedError('billing_unavailable')
    },
})

export const portal = authedAction({
    args: { returnTo: v.string() },
    returns: page,
    handler: async (): Promise<{ url: string }> => {
        throw codedError('billing_unavailable')
    },
})

export const changePlan = authedAction({
    args: offer,
    returns: v.null(),
    handler: async (): Promise<null> => {
        throw codedError('billing_unavailable')
    },
})

export const cancel = authedAction({
    args: {},
    returns: v.null(),
    handler: async (): Promise<null> => {
        throw codedError('billing_unavailable')
    },
})

export const keep = authedAction({
    args: {},
    returns: v.null(),
    handler: async (): Promise<null> => {
        throw codedError('billing_unavailable')
    },
})

export const refresh = authedAction({
    args: {},
    returns: v.null(),
    handler: async (): Promise<null> => {
        throw codedError('billing_unavailable')
    },
})
