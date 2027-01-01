import { z } from 'zod'

export const stepProgressSchema = z.object({
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
})
export type StepProgress = z.infer<typeof stepProgressSchema>
