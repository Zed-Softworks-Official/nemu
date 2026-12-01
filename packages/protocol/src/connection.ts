import { z } from 'zod'

export const connectionModeSchema = z.enum([
    'lan',
    'relay',
    'offline',
    'probing',
])
export type ConnectionMode = z.infer<typeof connectionModeSchema>

/** The LAN WebSocket, which carries events and live tails, or its loss. */
export const lanSocketSchema = z.enum(['open', 'dropped'])
export type LanSocket = z.infer<typeof lanSocketSchema>

export const connectionStatusSchema = z.object({
    mode: connectionModeSchema,
    label: z.enum(['Home', 'Remote', 'Offline', 'Connecting']),
    baseUrl: z.string().nullable().optional(),
    controllerId: z.string().nullable().optional(),
    /** On LAN, whether its WebSocket is open or dropped and reconnecting. */
    lanSocket: lanSocketSchema.optional(),
})
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>

export function statusFromMode(mode: ConnectionMode): ConnectionStatus {
    switch (mode) {
        case 'lan':
            return { mode, label: 'Home' }
        case 'relay':
            return { mode, label: 'Remote' }
        case 'probing':
            return { mode, label: 'Connecting' }
        default:
            return { mode: 'offline', label: 'Offline' }
    }
}
