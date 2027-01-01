import { z } from 'zod'

import { stepProgressSchema } from './step-progress.ts'
import { updateWindowSchema } from './update-window.ts'

const instantSchema = z.iso.datetime({ offset: true })

const RUNNING_OS_UPDATE_STEPS = [
    'downloading',
    'writing',
    'stoppingServices',
    'restarting',
    'checkingHealth',
    'fallingBack',
    'unknown',
] as const

export const runningOsUpdateStepSchema = z
    .enum(RUNNING_OS_UPDATE_STEPS)
    .catch('unknown')
export type RunningOsUpdateStep = z.infer<typeof runningOsUpdateStepSchema>

export const osUpdateStepSchema = z
    .enum(['readyToRestart', ...RUNNING_OS_UPDATE_STEPS])
    .catch('unknown')
export type OsUpdateStep = z.infer<typeof osUpdateStepSchema>

export const osUpdateSchema = z.object({
    step: osUpdateStepSchema,
    stepProgress: stepProgressSchema,
    startedAt: instantSchema,
    targetOsVersion: z.string().optional(),
    previousOsVersion: z.string().optional(),
})
export type OsUpdate = z.infer<typeof osUpdateSchema>

export const osFallBackReasonSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('didNotStart') }),
    z.object({ kind: z.literal('interrupted') }),
    z.object({ kind: z.literal('unhealthy'), service: z.string() }),
    z.object({ kind: z.literal('notConfirmed'), error: z.string() }),
])
export type OsFallBackReason = z.infer<typeof osFallBackReasonSchema>

const endedOsUpdateSchema = z.object({
    startedAt: instantSchema,
    finishedAt: instantSchema,
    osVersion: z.string().optional(),
})

export const osUpdateResultSchema = z.discriminatedUnion('outcome', [
    endedOsUpdateSchema.extend({ outcome: z.literal('installed') }),
    endedOsUpdateSchema.extend({
        outcome: z.literal('fellBack'),
        reason: osFallBackReasonSchema.optional().catch(undefined),
    }),
    endedOsUpdateSchema.extend({
        outcome: z.literal('failed'),
        error: z.string().optional(),
    }),
])
export type OsUpdateResult = z.infer<typeof osUpdateResultSchema>

export const osReleaseCheckSchema = z.discriminatedUnion('result', [
    z.object({ result: z.literal('notChecked') }),
    z.object({ result: z.literal('noneToInstall') }),
    z.object({
        result: z.literal('available'),
        osVersion: z.string(),
        releaseNotes: z.string().nullable(),
    }),
    z.object({ result: z.literal('failed'), error: z.string().optional() }),
])
export type OsReleaseCheck = z.infer<typeof osReleaseCheckSchema>

export const osStatusSchema = z.object({
    osVersion: z.string(),
    board: z.string(),
    osRelease: osReleaseCheckSchema,
    update: osUpdateSchema.optional().catch(undefined),
    lastUpdateResult: osUpdateResultSchema.optional().catch(undefined),
    updateWindow: updateWindowSchema.extend({ timezone: z.string() }),
    restartExpectedAt: instantSchema.optional(),
    supportAccess: z.boolean().optional(),
})
export type OsStatus = z.infer<typeof osStatusSchema>

export const lanOsUpdateSchema = z.object({
    step: runningOsUpdateStepSchema,
    stepProgress: stepProgressSchema,
})
export type LanOsUpdate = z.infer<typeof lanOsUpdateSchema>

export const installOsReleaseErrorCode = {
    ownerRequired: 'owner_required',
    updaterUnavailable: 'updater_unavailable',
    updateRunning: 'update_running',
    osUpdateRunning: 'os_update_running',
    backupRunning: 'backup_running',
    restoreRunning: 'restore_running',
    restartRunning: 'restart_running',
    controllerBusy: 'controller_busy',
    updateUnfinished: 'update_unfinished',
    rollbackUnfinished: 'rollback_unfinished',
    maintenance: 'maintenance',
    commissioningRunning: 'commissioning_running',
    checkFailed: 'os_release_check_failed',
    nothingToInstall: 'no_os_release',
} as const
export type InstallOsReleaseErrorCode =
    (typeof installOsReleaseErrorCode)[keyof typeof installOsReleaseErrorCode]
