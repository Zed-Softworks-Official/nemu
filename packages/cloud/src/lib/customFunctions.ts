import { action, mutation, query } from '@nemu/cloud/server'
import {
    customAction,
    customMutation,
    customQuery,
} from 'convex-helpers/server/customFunctions'
import { requireIdentity } from './auth'

export const authedQuery = customQuery(query, {
    args: {},
    input: async (ctx, args) => {
        const identity = await requireIdentity(ctx)
        return { ctx: { ...ctx, identity }, args }
    },
})

export const authedMutation = customMutation(mutation, {
    args: {},
    input: async (ctx, args) => {
        const identity = await requireIdentity(ctx)
        return { ctx: { ...ctx, identity }, args }
    },
})

export const authedAction = customAction(action, {
    args: {},
    input: async (ctx, args) => {
        const identity = await requireIdentity(ctx)
        return { ctx: { ...ctx, identity }, args }
    },
})
