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

/**
 * Cloud backup (NEM-462): Core uploads a nightly Home backup to Convex for
 * a Home whose best Owner Plan is Supporter or Whale. Convex keeps only the
 * sealed archive; the key stays with the Owners.
 */

/** What Convex says about the Home's Cloud backup. */
export const cloudBackupAccountSchema = z.object({
    optedIn: z.boolean(),
    /** The best Plan among the Home's Owners. */
    plan: z.enum(['community', 'supporter', 'whale']),
    /** How many Cloud backups Convex keeps: 0, 2 or 7. */
    retention: z.number().int().nonnegative(),
    backups: z.number().int().nonnegative(),
    /** When the Home stopped being entitled, in ms. */
    lapsedAt: z.number().nullable(),
    /** When Convex deletes the Cloud backups, 30 days after that, in ms. */
    deleteAt: z.number().nullable(),
})

/** How the last Cloud backup went. */
export const lastCloudBackupSchema = z.object({
    state: z.enum(['succeeded', 'failed', 'skipped']),
    code: z.string().optional(),
    /** Why it failed or was skipped, to show the Owner. */
    reason: z.string().optional(),
    at: z.string(),
})

export const cloudBackupStatusReplySchema = z.object({
    type: z.literal('cloudBackupStatus'),
    enabled: z.boolean(),
    /** `HH:MM` in the Home timezone. */
    backupTime: z.string(),
    /** The Home timezone; null means UTC. */
    timezone: z.string().nullable(),
    /** When the next nightly backup, or its retry, runs while on. */
    nextBackupAt: z.string().nullable(),
    /** A Cloud backup is running now. */
    running: z.boolean(),
    lastBackup: lastCloudBackupSchema.nullable(),
    lastSuccessAt: z.string().nullable(),
    nightsWithoutSuccess: z.number().int().nonnegative(),
    /** Show Owners the banner: three nights without a Cloud backup. */
    banner: z.boolean(),
    /** Null when Convex couldn't be asked. */
    cloud: cloudBackupAccountSchema.nullable(),
})
export type CloudBackupStatus = Omit<
    z.infer<typeof cloudBackupStatusReplySchema>,
    'type'
>

/**
 * A Cloud backup restore before the Archiver takes it: Core downloads the
 * archive itself. Once the Archiver has it Core stops, and the restore's
 * outcome is read like any other (`getRestoreOutcome`).
 */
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
    /** None while no Cloud backup restore has run since Core started. */
    progress: cloudRestoreProgressSchema.nullable(),
})

/**
 * Restores a Cloud backup onto this Controller. `downloadUrl` is a grant
 * Convex made for this Controller (`cloudBackups:downloadGrant` with
 * `forControllerId`); the key is as for `beginRestore`.
 */
export const restoreCloudBackupRequestSchema = z.object({
    type: z.literal('restoreCloudBackup'),
    confirm: z.boolean(),
    /**
     * The Owner confirmed the Controller the backup came from is retired.
     * Needed only for a Cloud backup of another Controller.
     */
    previousControllerRetired: z.boolean().optional(),
    downloadUrl: z.string(),
    backupKey: z.string().optional(),
    recoveryKey: z.string().optional(),
})
export type RestoreCloudBackupRequest = Omit<
    z.infer<typeof restoreCloudBackupRequestSchema>,
    'type'
>

/** Owner requests for Cloud backup; the settings answer `cloudBackupStatus`. */
const cloudBackupRequestSchemas = [
    z.object({ type: z.literal('getCloudBackupStatus') }),
    /** Off deletes the Home's Cloud backups. */
    z.object({ type: z.literal('setCloudBackup'), on: z.boolean() }),
    /** `HH:MM` in the Home timezone. */
    z.object({ type: z.literal('setCloudBackupTime'), time: z.string() }),
    /** Takes a Cloud backup now, in the background. */
    z.object({ type: z.literal('backUpNow') }),
    /** Local link only; answers `cloudRestoreProgress`. */
    restoreCloudBackupRequestSchema,
    z.object({ type: z.literal('getCloudRestoreProgress') }),
] as const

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
    ...cloudBackupRequestSchemas,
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
    cloudBackupStatusReplySchema,
    cloudRestoreProgressReplySchema,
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
    /**
     * As `beginHomeRestore`, but Core downloads a Cloud backup from a grant
     * Convex made for this Controller. Answers `cloudRestoreProgress`.
     */
    z.strictObject({
        type: z.literal('beginHomeCloudRestore'),
        runId: z.string().min(1),
        sealedKey: sealedRestoreKeySchema.optional(),
        /** The Owner confirmed the Controller the backup came from is retired. */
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
