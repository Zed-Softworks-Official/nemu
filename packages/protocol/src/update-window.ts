import { z } from 'zod'

export const updateWindowSchema = z.object({
    start: z.string(),
    end: z.string(),
})
export type UpdateWindow = z.infer<typeof updateWindowSchema>

export const updateWindowRequestSchemas = [
    z.object({ type: z.literal('getUpdateWindow') }),
    updateWindowSchema.extend({ type: z.literal('setUpdateWindow') }),
] as const

export const updateWindowReplySchema = updateWindowSchema.extend({
    type: z.literal('updateWindow'),
})

export const updateWindowErrorCode = {
    ownerRequired: 'owner_required',
    invalidTime: 'invalid_update_window_time',
    tooShort: 'update_window_too_short',
} as const
export type UpdateWindowErrorCode =
    (typeof updateWindowErrorCode)[keyof typeof updateWindowErrorCode]
