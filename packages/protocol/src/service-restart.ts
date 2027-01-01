import { z } from 'zod'

export const restartServiceRequestSchema = z.object({ service: z.string() })

export const restartServiceResponseSchema = z.object({ started: z.boolean() })
export type RestartServiceResponse = z.infer<
    typeof restartServiceResponseSchema
>

export const serviceRestartErrorCode = {
    ownerRequired: 'owner_required',
    serviceNotRestartable: 'service_not_restartable',
    serviceNotDown: 'service_not_down',
    restarterUnavailable: 'restarter_unavailable',
    updateRunning: 'update_running',
    osUpdateRunning: 'os_update_running',
    backupRunning: 'backup_running',
    restoreRunning: 'restore_running',
    maintenance: 'maintenance',
    restartRunning: 'restart_running',
    restartFailed: 'restart_failed',
} as const
export type ServiceRestartErrorCode =
    (typeof serviceRestartErrorCode)[keyof typeof serviceRestartErrorCode]
