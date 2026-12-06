import { z } from 'zod'
import { sealedRestoreKeySchema } from './relay-crypto/local-pairing.ts'

/**
 * Home backups (NEM-146, ADR-0049, ADR-0050): an Owner saves the whole Home
 * as a file and restores one. A Local link carries at most 32 MiB in one
 * message, so a file moves in pieces of base64url: the Owner pulls a saved
 * backup by offset and pushes a file being restored by offset. Saving and
 * restoring run only on a Local link; Members are refused every request.
 */

/** A local backup an Owner saved as a file. Core keeps only this record. */
export const localBackupRecordSchema = z.object({
    id: z.string(),
    createdAt: z.string(),
    savedBy: z.object({ userId: z.string().nullable(), email: z.string() }),
    bytes: z.number().int().nonnegative(),
    /** The Release the backup was taken on. */
    platformVersion: z.string(),
    /** The Backup key generation the file is encrypted to. */
    keyGeneration: z.number().int().positive(),
})
export type LocalBackupRecord = z.infer<typeof localBackupRecordSchema>

/**
 * How a restore ended, as the Archiver kept it: Core reads it once it is
 * back, since the restore stopped it before it could answer.
 */
export const restoreOutcomeSchema = z.discriminatedUnion('state', [
    z.object({ state: z.literal('running'), startedAt: z.number() }),
    z.object({
        state: z.literal('restored'),
        startedAt: z.number(),
        finishedAt: z.number(),
        /** The Release the backup was taken on. */
        platformVersion: z.string(),
        /** The backup came from an older Release and was migrated forward. */
        migrated: z.boolean(),
    }),
    z.object({
        state: z.literal('failed'),
        startedAt: z.number(),
        finishedAt: z.number(),
        code: z.string(),
        message: z.string(),
        /** The newer Release to install first, for `backup_newer_release`. */
        platformVersion: z.string().optional(),
    }),
])
export type RestoreOutcome = z.infer<typeof restoreOutcomeSchema>

/**
 * The backup comes from a newer Release than this Controller runs. The
 * refusal's `details.platformVersion` names it: install it, then try again.
 */
export const BACKUP_NEWER_RELEASE_ERROR_CODE = 'backup_newer_release'

/**
 * The backup is of another Controller, and the Owner hasn't confirmed that
 * Controller is retired (NEM-147). The restored Home takes over its
 * identity, so the old one must never run again: ask the Owner to turn it
 * off for good, then restore with `previousControllerRetired`.
 */
export const RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE =
    'retirement_confirmation_required'

const pieceFields = {
    uploadId: z.string(),
    offset: z.number().int().nonnegative(),
    /** At most the upload's `pieceBytes`, base64url. */
    data: z.string(),
    /** Ends the file. Its answer comes once the Archiver accepts it. */
    last: z.boolean().optional(),
}

export const restoreUploadReplySchema = z.object({
    type: z.literal('restoreUpload'),
    uploadId: z.string(),
    /** The most one piece may carry. */
    pieceBytes: z.number().int().positive(),
})

/**
 * What a restore piece did: Core holds the file up to `received`, or the
 * Archiver accepted it and is replacing the Home. Core stops next, so the
 * last piece may get no answer at all.
 */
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
    /** None when this Controller has never restored. */
    restore: restoreOutcomeSchema.nullable(),
})

/**
 * Starts restoring a file onto this Controller. The Owner must confirm,
 * since it replaces the Home. A key is needed only when this Controller
 * doesn't hold the backup's: the Backup key from an Owner's Access Client
 * (base64url), or the Recovery Key as typed.
 */
export const beginRestoreRequestSchema = z.object({
    type: z.literal('beginRestore'),
    confirm: z.boolean(),
    /**
     * The Owner confirmed the Controller the backup came from is retired.
     * Needed only for a backup of another Controller.
     */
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

/** Owner requests for Home backups on a Home the client belongs to. */
export const homeBackupRequestSchemas = [
    z.object({ type: z.literal('listBackups') }),
    /** Deletes the record. The file is the Owner's to delete. */
    z.object({ type: z.literal('deleteLocalBackup'), backupId: z.string() }),
    /** Local link only: starts a backup for this client to pull. */
    z.object({ type: z.literal('saveLocalBackup') }),
    /** Local link only: the piece at `offset`. */
    z.object({
        type: z.literal('readLocalBackup'),
        downloadId: z.string(),
        offset: z.number().int().nonnegative(),
    }),
    /** Local link only. */
    beginRestoreRequestSchema,
    /** Local link only: one piece of the file being restored. */
    uploadRestorePieceRequestSchema,
    z.object({ type: z.literal('getRestoreOutcome') }),
] as const

export const backupListReplySchema = z.object({
    type: z.literal('backups'),
    /** The current Backup key generation; older files need older keys. */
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
    /** On the last piece: the record Core kept. */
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
] as const

/**
 * Restore a Home, as pairing handshakes on an unclaimed Controller whose
 * Claim window is open: a signed run's start, then the key sealed to it
 * (`sealRestoreKey`), then the file in pieces. The upload ID is the
 * credential for the pieces.
 */
export const homeRestoreHandshakeSchemas = [
    z.strictObject({
        type: z.literal('beginHomeRestore'),
        runId: z.string().min(1),
        sealedKey: sealedRestoreKeySchema.optional(),
        /** The Owner confirmed the Controller the backup came from is retired. */
        previousControllerRetired: z.boolean().optional(),
    }),
    z.strictObject({
        type: z.literal('uploadHomeRestorePiece'),
        ...pieceFields,
    }),
    z.strictObject({ type: z.literal('getHomeRestoreOutcome') }),
] as const

export const homeRestoreHandshakeReplySchemas = [
    restoreUploadReplySchema,
    ...restoreProgressReplySchemas,
    restoreOutcomeReplySchema,
] as const
