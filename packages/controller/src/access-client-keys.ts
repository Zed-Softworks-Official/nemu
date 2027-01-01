import {
    ApiError,
    keysRefused,
    NOT_PAIRED_ERROR_CODE,
    PAIR_AGAIN_ERROR_CODES,
    type PairAgainReason,
    pairAgainReasonSchema,
} from '@nemu/protocol'
import {
    acceptableEncryptionKey,
    acceptableSigningKey,
    b64urlDecode,
    b64urlEncode,
    type Ed25519Signer,
    ed25519PublicKey,
    ed25519Signer,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { z } from 'zod'

export {
    keysRefused,
    NOT_PAIRED_ERROR_CODE,
    PAIR_AGAIN_ERROR_CODES,
    type PairAgainReason,
}

const ALREADY_REMOVED_CODES: ReadonlySet<string> = new Set([
    'unauthorized',
    'not_found',
    'inactive_membership',
    ...PAIR_AGAIN_ERROR_CODES,
])

export function accessAlreadyRemoved(cause: unknown): boolean {
    return cause instanceof ApiError && ALREADY_REMOVED_CODES.has(cause.code)
}

export type AccessClientKeys = {
    signingKey: Uint8Array
    encryptionKey: Uint8Array
    signer: Ed25519Signer
}

export type AccessClientEnrollment = {
    controllerId: string
    accessClientId: string
    membershipId: string
    grant: string
    controllerSigningKey: Uint8Array
    controllerEncryptionKey: Uint8Array
    identityEpoch?: number
}

export type AccessClientRecord = {
    keys: AccessClientKeys
    enrollment: AccessClientEnrollment
}

export interface AccessClientKeyStore {
    generate(): Promise<AccessClientKeys>
    save(record: AccessClientRecord): Promise<void>
    load(controllerId: string): Promise<AccessClientRecord | null>
    clear(controllerId: string): Promise<void>
}

export interface PendingAccessClientKeys {
    keepPending(
        controllerId: string,
        keys: AccessClientKeys,
        expiresAt: number
    ): Promise<void>
    loadPending(controllerId: string): Promise<AccessClientKeys | null>
    discardPending(controllerId: string): Promise<void>
}

export class SignedRefusal extends ApiError {
    constructor(
        code: string,
        message: string,
        status?: number,
        details?: unknown
    ) {
        super(code, message, status, details)
        this.name = 'SignedRefusal'
    }
}

export function pairAgainReason(error: unknown): PairAgainReason | null {
    if (!(error instanceof ApiError)) return null
    const parsed = pairAgainReasonSchema.safeParse(error.code)
    if (!parsed.success) return null
    const reason = parsed.data
    if (keysRefused(reason) && !(error instanceof SignedRefusal)) return null
    return reason
}

function randomSecret(): Uint8Array {
    return crypto.getRandomValues(new Uint8Array(32))
}

export function accessClientKeysFromSecrets(
    signingSecret: Uint8Array,
    encryptionSecret: Uint8Array
): AccessClientKeys {
    return {
        signingKey: ed25519PublicKey(signingSecret),
        encryptionKey: x25519PublicKey(encryptionSecret),
        signer: ed25519Signer(signingSecret),
    }
}

export function createMemoryAccessClientKeyStore(): AccessClientKeyStore &
    PendingAccessClientKeys {
    const records = new Map<string, AccessClientRecord>()
    const pending = new Map<
        string,
        { keys: AccessClientKeys; expiresAt: number }
    >()
    return {
        generate: async () =>
            accessClientKeysFromSecrets(randomSecret(), randomSecret()),
        save: async (record) => {
            records.set(record.enrollment.controllerId, record)
            pending.delete(record.enrollment.controllerId)
        },
        keepPending: async (controllerId, keys, expiresAt) => {
            pending.set(controllerId, { keys, expiresAt })
        },
        loadPending: async (controllerId) => {
            const kept = pending.get(controllerId)
            if (!kept) return null
            if (kept.expiresAt <= Date.now()) {
                pending.delete(controllerId)
                return null
            }
            return kept.keys
        },
        discardPending: async (controllerId) => {
            pending.delete(controllerId)
        },
        load: async (controllerId) => records.get(controllerId) ?? null,
        clear: async (controllerId) => {
            records.delete(controllerId)
        },
    }
}

export type StagedAccessClientKeyStore = {
    store: AccessClientKeyStore
    staged(): AccessClientRecord | null
    commit(): Promise<AccessClientRecord>
}

export function stageAccessClientKeys(
    target: AccessClientKeyStore
): StagedAccessClientKeyStore {
    let staged: AccessClientRecord | null = null
    return {
        store: {
            generate: () => target.generate(),
            save: async (record) => {
                staged = record
            },
            load: async (controllerId) =>
                staged?.enrollment.controllerId === controllerId
                    ? staged
                    : null,
            clear: async (controllerId) => {
                if (staged?.enrollment.controllerId === controllerId) {
                    staged = null
                }
            },
        },
        staged: () => staged,
        async commit() {
            if (!staged) throw new Error('Pairing kept no Access Client keys')
            await target.save(staged)
            return staged
        },
    }
}

type StoredEnrollment = {
    controllerId: string
    accessClientId: string
    membershipId: string
    grant: string
    controllerSigningKey: string
    controllerEncryptionKey: string
    identityEpoch?: number
}

export function serializeEnrollment(
    enrollment: AccessClientEnrollment
): StoredEnrollment {
    const stored: StoredEnrollment = {
        controllerId: enrollment.controllerId,
        accessClientId: enrollment.accessClientId,
        membershipId: enrollment.membershipId,
        grant: enrollment.grant,
        controllerSigningKey: b64urlEncode(enrollment.controllerSigningKey),
        controllerEncryptionKey: b64urlEncode(
            enrollment.controllerEncryptionKey
        ),
    }
    if (enrollment.identityEpoch !== undefined) {
        stored.identityEpoch = enrollment.identityEpoch
    }
    return stored
}

const b64urlKey32Schema = z.string().transform((text, ctx) => {
    const bytes = b64urlDecode(text)
    if (bytes?.length === 32) return bytes
    ctx.addIssue({ code: 'custom', message: 'Expected 32 bytes' })
    return z.NEVER
})

export const bytes32Schema = z.custom<Uint8Array>(
    (value) => value instanceof Uint8Array && value.length === 32
)

const storedEnrollmentSchema = z.object({
    controllerId: z.string().min(1),
    accessClientId: z.string().min(1),
    membershipId: z.string().min(1),
    grant: z.string().min(1),
    controllerSigningKey: b64urlKey32Schema.refine(acceptableSigningKey),
    controllerEncryptionKey: b64urlKey32Schema.refine(acceptableEncryptionKey),
    identityEpoch: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .optional()
        .catch(undefined),
})

export function parseEnrollment(value: unknown): AccessClientEnrollment | null {
    const parsed = storedEnrollmentSchema.safeParse(value)
    if (!parsed.success) return null
    const { identityEpoch, ...enrollment } = parsed.data
    return identityEpoch === undefined
        ? enrollment
        : { ...enrollment, identityEpoch }
}

export type AccessClientSecretStorage = {
    get(controllerId: string): Promise<string | null> | string | null
    set(controllerId: string, value: string): Promise<void> | void
    delete(controllerId: string): Promise<void> | void
}

const SECRET_RECORD_VERSION = 1

const secretRecordSchema = z.object({
    version: z.literal(SECRET_RECORD_VERSION),
    signingSecret: b64urlKey32Schema,
    encryptionSecret: b64urlKey32Schema,
    enrollment: z.unknown(),
})

export function createSecretAccessClientKeyStore(
    storage: AccessClientSecretStorage
): AccessClientKeyStore {
    const pending = new Map<
        string,
        { signingSecret: Uint8Array; encryptionSecret: Uint8Array }
    >()
    return {
        async generate() {
            const signingSecret = randomSecret()
            const encryptionSecret = randomSecret()
            const keys = accessClientKeysFromSecrets(
                signingSecret,
                encryptionSecret
            )
            pending.set(b64urlEncode(keys.signingKey), {
                signingSecret,
                encryptionSecret,
            })
            return keys
        },
        async save(record) {
            const secrets = pending.get(b64urlEncode(record.keys.signingKey))
            if (!secrets) {
                throw new Error(
                    'These Access Client keys were not generated by this store'
                )
            }
            await storage.set(
                record.enrollment.controllerId,
                JSON.stringify({
                    version: SECRET_RECORD_VERSION,
                    signingSecret: b64urlEncode(secrets.signingSecret),
                    encryptionSecret: b64urlEncode(secrets.encryptionSecret),
                    enrollment: serializeEnrollment(record.enrollment),
                })
            )
        },
        async load(controllerId) {
            const raw = await storage.get(controllerId)
            if (!raw) return null
            let value: unknown
            try {
                value = JSON.parse(raw)
            } catch {
                return null
            }
            const record = secretRecordSchema.safeParse(value)
            if (!record.success) return null
            const { signingSecret, encryptionSecret } = record.data
            const enrollment = parseEnrollment(record.data.enrollment)
            if (!enrollment || enrollment.controllerId !== controllerId) {
                return null
            }
            const keys = accessClientKeysFromSecrets(
                signingSecret,
                encryptionSecret
            )
            pending.set(b64urlEncode(keys.signingKey), {
                signingSecret,
                encryptionSecret,
            })
            return { keys, enrollment }
        },
        async clear(controllerId) {
            await storage.delete(controllerId)
        },
    }
}
