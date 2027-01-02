import { z } from 'zod'
import { PLANS } from './plans.ts'
import { sealedRestoreKeySchema } from './relay-crypto/local-pairing.ts'

export const localBackupRecordSchema = z.object({
    id: z.string(),
    createdAt: z.string(),
    savedBy: z.object({ userId: z.string().nullable(), email: z.string() }),
    bytes: z.number().int().nonnegative(),
    platformVersion: z.string(),
    keyGeneration: z.number().int().positive(),
})
export type LocalBackupRecord = z.infer<typeof localBackupRecordSchema>

export const restoreOutcomeSchema = z.discriminatedUnion('state', [
    z.object({ state: z.literal('running'), startedAt: z.number() }),
    z.object({
        state: z.literal('restored'),
        startedAt: z.number(),
        finishedAt: z.number(),
        platformVersion: z.string(),
        migrated: z.boolean(),
    }),
    z.object({
        state: z.literal('failed'),
        startedAt: z.number(),
        finishedAt: z.number(),
        code: z.string(),
        message: z.string(),
        platformVersion: z.string().optional(),
    }),
])
export type RestoreOutcome = z.infer<typeof restoreOutcomeSchema>

export const BACKUP_NEWER_RELEASE_ERROR_CODE = 'backup_newer_release'

export const RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE =
    'retirement_confirmation_required'

const pieceFields = {
    uploadId: z.string(),
    offset: z.number().int().nonnegative(),
    data: z.string(),
    last: z.boolean().optional(),
}

export const restoreUploadReplySchema = z.object({
    type: z.literal('restoreUpload'),
    uploadId: z.string(),
    pieceBytes: z.number().int().positive(),
})

export const restoreProgressReplySchemas = [
    z.object({
        type: z.literal('restoreProgress'),
        state: z.literal('received'),
        received: z.number().int().nonnegative(),
    }),
    z.object({
        type: z.literal('restoreProgress'),
        state: z.literal('started'),
    }),
] as const

export const restoreOutcomeReplySchema = z.object({
    type: z.literal('restoreOutcome'),
    restore: restoreOutcomeSchema.nullable(),
})

export const beginRestoreRequestSchema = z.object({
    type: z.literal('beginRestore'),
    confirm: z.boolean(),
    previousControllerRetired: z.boolean().optional(),
    backupKey: z.string().optional(),
    recoveryKey: z.string().optional(),
})
export type BeginRestoreRequest = Omit<
    z.infer<typeof beginRestoreRequestSchema>,
    'type'
>

export const uploadRestorePieceRequestSchema = z.object({
    type: z.literal('uploadRestorePiece'),
    ...pieceFields,
})
export type RestorePiece = Omit<
    z.infer<typeof uploadRestorePieceRequestSchema>,
    'type'
>

export const cloudBackupAccountSchema = z.object({
    optedIn: z.boolean(),
    plan: z.enum(PLANS),
    retention: z.number().int().nonnegative(),
    backups: z.number().int().nonnegative(),
    lapsedAt: z.number().nullable(),
    deleteAt: z.number().nullable(),
    usedBytes: z.number().int().nonnegative().optional(),
    allowedBytes: z.number().int().nonnegative().optional(),
})

export const STORAGE_LIMIT_ERROR_CODE = 'storage_limit'

export const lastCloudBackupSchema = z.object({
    state: z.enum(['succeeded', 'failed', 'skipped']),
    code: z.string().optional(),
    reason: z.string().optional(),
    at: z.string(),
})

export const cloudBackupStatusReplySchema = z.object({
    type: z.literal('cloudBackupStatus'),
    enabled: z.boolean(),
    backupTime: z.string(),
    timezone: z.string().nullable(),
    nextBackupAt: z.string().nullable(),
    running: z.boolean(),
    lastBackup: lastCloudBackupSchema.nullable(),
    lastSuccessAt: z.string().nullable(),
    nightsWithoutSuccess: z.number().int().nonnegative(),
    banner: z.boolean(),
    cloud: cloudBackupAccountSchema.nullable(),
})
export type CloudBackupStatus = Omit<
    z.infer<typeof cloudBackupStatusReplySchema>,
    'type'
>

export const cloudRestoreProgressSchema = z.discriminatedUnion('state', [
    z.object({
        state: z.literal('downloading'),
        received: z.number().int().nonnegative(),
    }),
    z.object({
        state: z.literal('failed'),
        code: z.string(),
        message: z.string(),
    }),
])
export type CloudRestoreProgress = z.infer<typeof cloudRestoreProgressSchema>

export const cloudRestoreProgressReplySchema = z.object({
    type: z.literal('cloudRestoreProgress'),
    progress: cloudRestoreProgressSchema.nullable(),
})

export const restoreCloudBackupRequestSchema = z.object({
    type: z.literal('restoreCloudBackup'),
    confirm: z.boolean(),
    previousControllerRetired: z.boolean().optional(),
    downloadUrl: z.string(),
    backupKey: z.string().optional(),
    recoveryKey: z.string().optional(),
})
export type RestoreCloudBackupRequest = Omit<
    z.infer<typeof restoreCloudBackupRequestSchema>,
    'type'
>

const cloudBackupRequestSchemas = [
    z.object({ type: z.literal('getCloudBackupStatus') }),
    z.object({ type: z.literal('setCloudBackup'), on: z.boolean() }),
    z.object({ type: z.literal('setCloudBackupTime'), time: z.string() }),
    z.object({ type: z.literal('backUpNow') }),
    restoreCloudBackupRequestSchema,
    z.object({ type: z.literal('getCloudRestoreProgress') }),
] as const

export const homeBackupRequestSchemas = [
    z.object({ type: z.literal('listBackups') }),
    z.object({ type: z.literal('deleteLocalBackup'), backupId: z.string() }),
    z.object({ type: z.literal('saveLocalBackup') }),
    z.object({
        type: z.literal('readLocalBackup'),
        downloadId: z.string(),
        offset: z.number().int().nonnegative(),
    }),
    beginRestoreRequestSchema,
    uploadRestorePieceRequestSchema,
    z.object({ type: z.literal('getRestoreOutcome') }),
    ...cloudBackupRequestSchemas,
] as const

export const backupListReplySchema = z.object({
    type: z.literal('backups'),
    keyGeneration: z.number().int().positive().nullable(),
    localBackups: z.array(localBackupRecordSchema),
})
export type BackupList = Omit<z.infer<typeof backupListReplySchema>, 'type'>

export const localBackupPieceReplySchema = z.object({
    type: z.literal('localBackupPiece'),
    downloadId: z.string(),
    offset: z.number().int().nonnegative(),
    data: z.string(),
    done: z.boolean(),
    backup: localBackupRecordSchema.optional(),
})
export type LocalBackupPiece = Omit<
    z.infer<typeof localBackupPieceReplySchema>,
    'type'
>

export type RestoreUpload = Omit<
    z.infer<typeof restoreUploadReplySchema>,
    'type'
>
export type RestorePieceAnswer =
    | { state: 'received'; received: number }
    | { state: 'started' }

export const homeBackupReplySchemas = [
    backupListReplySchema,
    z.object({ type: z.literal('localBackupDeleted'), backupId: z.string() }),
    z.object({ type: z.literal('localBackupStarted'), downloadId: z.string() }),
    localBackupPieceReplySchema,
    restoreUploadReplySchema,
    ...restoreProgressReplySchemas,
    restoreOutcomeReplySchema,
    cloudBackupStatusReplySchema,
    cloudRestoreProgressReplySchema,
] as const

export const homeRestoreHandshakeSchemas = [
    z.strictObject({
        type: z.literal('beginHomeRestore'),
        runId: z.string().min(1),
        sealedKey: sealedRestoreKeySchema.optional(),
        previousControllerRetired: z.boolean().optional(),
    }),
    z.strictObject({
        type: z.literal('uploadHomeRestorePiece'),
        ...pieceFields,
    }),
    z.strictObject({ type: z.literal('getHomeRestoreOutcome') }),
    z.strictObject({
        type: z.literal('beginHomeCloudRestore'),
        runId: z.string().min(1),
        sealedKey: sealedRestoreKeySchema.optional(),
        previousControllerRetired: z.boolean().optional(),
        downloadUrl: z.string(),
    }),
    z.strictObject({ type: z.literal('getHomeCloudRestoreProgress') }),
] as const

export const homeRestoreHandshakeReplySchemas = [
    restoreUploadReplySchema,
    ...restoreProgressReplySchemas,
    restoreOutcomeReplySchema,
    cloudRestoreProgressReplySchema,
] as const
