import { ApiError } from '@nemu/protocol'
import {
    b64urlEncode,
    type Ed25519Signer,
    isControllerId,
} from '@nemu/protocol/relay-crypto'
import { z } from 'zod'
import {
    type AccessClientKeyStore,
    type AccessClientKeys,
    bytes32Schema,
    type PendingAccessClientKeys,
    parseEnrollment,
    serializeEnrollment,
} from './access-client-keys.ts'

export const UNSUPPORTED_BROWSER_ERROR_CODE = 'unsupported_browser'

export type AccessClientKeyDatabase = {
    get(controllerId: string): Promise<unknown>
    put(controllerId: string, value: unknown): Promise<void>
    delete(controllerId: string): Promise<void>
    keys(): Promise<string[]>
}

export type PersistentStorage = {
    persist?(): Promise<boolean>
}

export type WebAccessClientKeyStoreOptions = {
    database?: AccessClientKeyDatabase
    pendingDatabase?: AccessClientKeyDatabase
    subtle?: SubtleCrypto | null
    storage?: PersistentStorage | null
}

const privateKeySchema = z.custom<CryptoKey>(
    (value) =>
        typeof CryptoKey !== 'undefined' &&
        value instanceof CryptoKey &&
        value.type === 'private'
)

const storedWebRecordSchema = z.object({
    version: z.literal(1),
    protection: z.literal('non-extractable'),
    signingPrivateKey: privateKeySchema,
    encryptionPrivateKey: privateKeySchema,
    signingKey: bytes32Schema,
    encryptionKey: bytes32Schema,
    enrollment: z.unknown(),
})
type StoredWebRecord = z.infer<typeof storedWebRecordSchema>

const pendingWebRecordSchema = storedWebRecordSchema
    .omit({ enrollment: true })
    .extend({ expiresAt: z.number() })

const legacyStoredBytesSchema = z.object({
    protection: z.literal('stored-bytes'),
})

type GeneratedKeys = {
    signingPrivateKey: CryptoKey
    encryptionPrivateKey: CryptoKey
    keys: AccessClientKeys
    pendingFor?: string
}

const DATABASE_NAME = 'nemu-access-clients'
const PENDING_DATABASE_NAME = 'nemu-channel-handoffs'
const OBJECT_STORE = 'records'

function request<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
}

export function openIndexedDbKeyDatabase(
    name = DATABASE_NAME
): AccessClientKeyDatabase {
    let opened: Promise<IDBDatabase> | null = null
    const db = () => {
        opened ??= new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open(name, 1)
            open.onupgradeneeded = () => {
                open.result.createObjectStore(OBJECT_STORE)
            }
            open.onsuccess = () => resolve(open.result)
            open.onerror = () => {
                opened = null
                reject(open.error)
            }
        })
        return opened
    }
    const run = async <T>(
        mode: IDBTransactionMode,
        work: (store: IDBObjectStore) => IDBRequest<T>
    ): Promise<T> => {
        const tx = (await db()).transaction(OBJECT_STORE, mode)
        const result = await request(work(tx.objectStore(OBJECT_STORE)))
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve()
            tx.onerror = () => reject(tx.error)
            tx.onabort = () => reject(tx.error)
        })
        return result
    }
    return {
        get: (controllerId) =>
            run('readonly', (store) => store.get(controllerId)),
        put: async (controllerId, value) => {
            await run('readwrite', (store) => store.put(value, controllerId))
        },
        delete: async (controllerId) => {
            await run('readwrite', (store) => store.delete(controllerId))
        },
        keys: async () =>
            (await run('readonly', (store) => store.getAllKeys())).map(String),
    }
}

function webSigner(subtle: SubtleCrypto, key: CryptoKey): Ed25519Signer {
    return {
        sign: async (message) =>
            new Uint8Array(
                await subtle.sign(
                    { name: 'Ed25519' },
                    key,
                    message as Uint8Array<ArrayBuffer>
                )
            ),
    }
}

async function generateWebKeys(subtle: SubtleCrypto): Promise<GeneratedKeys> {
    const signing = (await subtle.generateKey({ name: 'Ed25519' }, false, [
        'sign',
        'verify',
    ])) as CryptoKeyPair
    const encryption = (await subtle.generateKey({ name: 'X25519' }, false, [
        'deriveBits',
    ])) as CryptoKeyPair
    const signingKey = new Uint8Array(
        await subtle.exportKey('raw', signing.publicKey)
    )
    const encryptionKey = new Uint8Array(
        await subtle.exportKey('raw', encryption.publicKey)
    )
    return {
        signingPrivateKey: signing.privateKey,
        encryptionPrivateKey: encryption.privateKey,
        keys: {
            signingKey,
            encryptionKey,
            signer: webSigner(subtle, signing.privateKey),
        },
    }
}

function unsupportedBrowser(): ApiError {
    return new ApiError(
        UNSUPPORTED_BROWSER_ERROR_CODE,
        'This browser cannot make or keep Web Crypto Ed25519 and X25519 keys, so it cannot pair.'
    )
}

const SUPPORT_CHECK_ID = 'nemu-support-check'

function storedRecord(
    generated: GeneratedKeys,
    enrollment: unknown
): StoredWebRecord {
    return {
        version: 1,
        protection: 'non-extractable',
        signingPrivateKey: generated.signingPrivateKey,
        encryptionPrivateKey: generated.encryptionPrivateKey,
        signingKey: generated.keys.signingKey,
        encryptionKey: generated.keys.encryptionKey,
        enrollment,
    }
}

export function createWebAccessClientKeyStore(
    options: WebAccessClientKeyStoreOptions = {}
): AccessClientKeyStore &
    PendingAccessClientKeys & {
        supported(): Promise<boolean>
    } {
    let database = options.database ?? null
    const db = () => {
        database ??= openIndexedDbKeyDatabase()
        return database
    }
    let pendingDatabase = options.pendingDatabase ?? null
    const pendingDb = () => {
        pendingDatabase ??= openIndexedDbKeyDatabase(PENDING_DATABASE_NAME)
        return pendingDatabase
    }
    const subtle =
        options.subtle !== undefined
            ? options.subtle
            : (globalThis.crypto?.subtle ?? null)
    const storage =
        options.storage !== undefined
            ? options.storage
            : ((
                  globalThis as {
                      navigator?: { storage?: PersistentStorage }
                  }
              ).navigator?.storage ?? null)
    const pending = new Map<string, GeneratedKeys>()
    let askedToPersist = false
    let support: Promise<boolean> | null = null

    const persist = async () => {
        if (askedToPersist) return
        askedToPersist = true
        try {
            await storage?.persist?.()
        } catch {}
    }

    let forgotten: Promise<void> | null = null
    const forgetOldControllerIds = () => {
        forgotten ??= (async () => {
            try {
                const ids = await db().keys()
                for (const id of ids) {
                    if (id !== SUPPORT_CHECK_ID && !isControllerId(id)) {
                        await db().delete(id)
                    }
                }
            } catch {}
        })()
        return forgotten
    }

    const readRecord = async (
        controllerId: string
    ): Promise<StoredWebRecord | null> => {
        await forgetOldControllerIds()
        const value = await db().get(controllerId)
        if (legacyStoredBytesSchema.safeParse(value).success) {
            await db().delete(controllerId)
            return null
        }
        const record = storedWebRecordSchema.safeParse(value)
        return record.success ? record.data : null
    }

    const readsBack = async (id: string, signingKey: Uint8Array) => {
        const stored = storedWebRecordSchema.safeParse(await db().get(id))
        return (
            stored.success &&
            b64urlEncode(stored.data.signingKey) === b64urlEncode(signingKey)
        )
    }

    return {
        supported() {
            support ??= (async () => {
                if (!subtle) return false
                try {
                    const generated = await generateWebKeys(subtle)
                    try {
                        await db().put(
                            SUPPORT_CHECK_ID,
                            storedRecord(generated, null)
                        )
                        return await readsBack(
                            SUPPORT_CHECK_ID,
                            generated.keys.signingKey
                        )
                    } finally {
                        await db().delete(SUPPORT_CHECK_ID)
                    }
                } catch {
                    return false
                }
            })()
            return support
        },
        async generate() {
            if (!subtle) throw unsupportedBrowser()
            let generated: GeneratedKeys
            try {
                generated = await generateWebKeys(subtle)
            } catch {
                throw unsupportedBrowser()
            }
            pending.set(b64urlEncode(generated.keys.signingKey), generated)
            return generated.keys
        },
        async save(record) {
            const id = b64urlEncode(record.keys.signingKey)
            let generated = pending.get(id)
            if (!generated) {
                const stored = await readRecord(record.enrollment.controllerId)
                if (stored && b64urlEncode(stored.signingKey) === id) {
                    generated = {
                        signingPrivateKey: stored.signingPrivateKey,
                        encryptionPrivateKey: stored.encryptionPrivateKey,
                        keys: record.keys,
                    }
                }
            }
            if (!generated) {
                throw new Error(
                    'These Access Client keys were not generated by this store'
                )
            }
            const controllerId = record.enrollment.controllerId
            await db().put(
                controllerId,
                storedRecord(
                    { ...generated, keys: record.keys },
                    serializeEnrollment(record.enrollment)
                )
            )
            if (!(await readsBack(controllerId, record.keys.signingKey))) {
                await db().delete(controllerId)
                throw unsupportedBrowser()
            }
            pending.delete(id)
            if (generated.pendingFor === controllerId) {
                await pendingDb().delete(controllerId)
            }
            await persist()
        },
        async keepPending(controllerId, keys, expiresAt) {
            const generated = pending.get(b64urlEncode(keys.signingKey))
            if (!generated) {
                throw new Error(
                    'These Access Client keys were not generated by this store'
                )
            }
            const { enrollment: _, ...record } = storedRecord(generated, null)
            await pendingDb().put(controllerId, { ...record, expiresAt })
            generated.pendingFor = controllerId
        },
        async loadPending(controllerId) {
            const kept = pendingWebRecordSchema.safeParse(
                await pendingDb().get(controllerId)
            )
            if (!kept.success || kept.data.expiresAt <= Date.now() || !subtle) {
                await pendingDb().delete(controllerId)
                return null
            }
            const keys = {
                signingKey: kept.data.signingKey,
                encryptionKey: kept.data.encryptionKey,
                signer: webSigner(subtle, kept.data.signingPrivateKey),
            }
            pending.set(b64urlEncode(keys.signingKey), {
                signingPrivateKey: kept.data.signingPrivateKey,
                encryptionPrivateKey: kept.data.encryptionPrivateKey,
                keys,
                pendingFor: controllerId,
            })
            return keys
        },
        async discardPending(controllerId) {
            await pendingDb().delete(controllerId)
        },
        async load(controllerId) {
            const stored = await readRecord(controllerId)
            if (!stored) return null
            const enrollment = parseEnrollment(stored.enrollment)
            if (!enrollment || enrollment.controllerId !== controllerId) {
                return null
            }
            if (!subtle) return null
            return {
                keys: {
                    signingKey: stored.signingKey,
                    encryptionKey: stored.encryptionKey,
                    signer: webSigner(subtle, stored.signingPrivateKey),
                },
                enrollment,
            }
        },
        async clear(controllerId) {
            await forgetOldControllerIds()
            await db().delete(controllerId)
        },
    }
}
