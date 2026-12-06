import { z } from 'zod'

/**
 * The Home's Backup key (ADR-0050), as Core sends it to an Owner's Access
 * Client on a Local link: an X25519 key pair and its generation, both
 * halves base64url. Members never get it.
 */
export const backupKeyReplySchema = z.object({
    type: z.literal('backupKey'),
    generation: z.number().int().positive(),
    publicKey: z.string(),
    privateKey: z.string(),
})

/**
 * A new Recovery Key, shown to the Owner once. A retry of the same request
 * gets `recovery_key_not_resent` instead.
 */
export const recoveryKeyReplySchema = z.object({
    type: z.literal('recoveryKey'),
    recoveryKey: z.string(),
})

/** A retried `replaceRecoveryKey` whose new Recovery Key was already sent. */
export const RECOVERY_KEY_NOT_RESENT_ERROR_CODE = 'recovery_key_not_resent'

export const membershipRoleSchema = z.enum(['owner', 'member'])
export type MembershipRole = z.infer<typeof membershipRoleSchema>

/**
 * Owner-only Backup key and Recovery Key requests, and the role change
 * that decides who holds the key. `getBackupKey` and `replaceRecoveryKey`
 * run only on a Local link.
 */
export const backupKeyRequestSchemas = [
    z.object({ type: z.literal('getBackupKey') }),
    z.object({ type: z.literal('replaceRecoveryKey') }),
    /** Demoting an Owner makes the next Backup key generation. */
    z.object({
        type: z.literal('setMemberRole'),
        memberId: z.string(),
        role: membershipRoleSchema,
    }),
] as const

export type BackupKeyReply = z.infer<typeof backupKeyReplySchema>
