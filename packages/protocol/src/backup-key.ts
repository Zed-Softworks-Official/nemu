import { z } from 'zod'

export const backupKeyReplySchema = z.object({
    type: z.literal('backupKey'),
    generation: z.number().int().positive(),
    publicKey: z.string(),
    privateKey: z.string(),
})

export const recoveryKeyReplySchema = z.object({
    type: z.literal('recoveryKey'),
    recoveryKey: z.string(),
})

export const RECOVERY_KEY_NOT_RESENT_ERROR_CODE = 'recovery_key_not_resent'

export const membershipRoleSchema = z.enum(['owner', 'member'])
export type MembershipRole = z.infer<typeof membershipRoleSchema>

export const backupKeyRequestSchemas = [
    z.object({ type: z.literal('getBackupKey') }),
    z.object({ type: z.literal('replaceRecoveryKey') }),
    z.object({
        type: z.literal('setMemberRole'),
        memberId: z.string(),
        role: membershipRoleSchema,
    }),
] as const

export type BackupKeyReply = z.infer<typeof backupKeyReplySchema>
