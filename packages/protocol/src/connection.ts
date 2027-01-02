import { z } from 'zod'

export const connectionModeSchema = z.enum([
    'lan',
    'relay',
    'offline',
    'planRequired',
    'probing',
])
export type ConnectionMode = z.infer<typeof connectionModeSchema>

export const connectionStatusSchema = z.object({
    mode: connectionModeSchema,
    controllerId: z.string().nullable().optional(),
})
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>
