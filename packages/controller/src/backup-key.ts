import { ApiError } from '@nemu/protocol'
import {
    b64urlDecode,
    b64urlEncode,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { z } from 'zod'
import type { AccessClientSecretStorage } from './access-client-keys.ts'
import type { ControllerConnection } from './connection.ts'

export type BackupKey = {
    generation: number
    privateKey: Uint8Array
}

export interface BackupKeyStore {
    load(controllerId: string): Promise<BackupKey | null>
    save(controllerId: string, key: BackupKey): Promise<void>
    clear(controllerId: string): Promise<void>
}

export function createMemoryBackupKeyStore(): BackupKeyStore {
    const keys = new Map<string, BackupKey>()
    return {
        load: async (controllerId) => {
            const key = keys.get(controllerId)
            return key ? { ...key, privateKey: key.privateKey.slice() } : null
        },
        save: async (controllerId, key) => {
            keys.set(controllerId, {
                ...key,
                privateKey: key.privateKey.slice(),
            })
        },
        clear: async (controllerId) => {
            keys.delete(controllerId)
        },
    }
}

const RECORD_VERSION = 1

const storedBackupKeySchema = z.object({
    version: z.literal(RECORD_VERSION),
    generation: z.number().int().positive(),
    privateKey: z.string().transform((text, ctx) => {
        const bytes = b64urlDecode(text)
        if (bytes?.length === 32) return bytes
        ctx.addIssue({ code: 'custom', message: 'Expected 32 bytes' })
        return z.NEVER
    }),
})

export function createSecretBackupKeyStore(
    storage: AccessClientSecretStorage
): BackupKeyStore {
    return {
        async load(controllerId) {
            const raw = await storage.get(controllerId)
            if (!raw) return null
            let value: unknown
            try {
                value = JSON.parse(raw)
            } catch {
                return null
            }
            const parsed = storedBackupKeySchema.safeParse(value)
            if (!parsed.success) return null
            return {
                generation: parsed.data.generation,
                privateKey: parsed.data.privateKey,
            }
        },
        async save(controllerId, key) {
            await storage.set(
                controllerId,
                JSON.stringify({
                    version: RECORD_VERSION,
                    generation: key.generation,
                    privateKey: b64urlEncode(key.privateKey),
                })
            )
        },
        async clear(controllerId) {
            await storage.delete(controllerId)
        },
    }
}

export type BackupKeySync = 'stored' | 'unchanged' | 'cleared' | 'unavailable'

function sameKey(a: BackupKey | null, b: BackupKey): boolean {
    return (
        a !== null &&
        a.generation === b.generation &&
        a.privateKey.length === b.privateKey.length &&
        a.privateKey.every((byte, i) => byte === b.privateKey[i])
    )
}

export async function syncBackupKey(options: {
    connection: ControllerConnection
    controllerId: string
    store: BackupKeyStore
}): Promise<BackupKeySync> {
    const { connection, controllerId, store } = options
    const { mode } = connection.getStatus()
    if (mode !== 'lan' && mode !== 'relay') return 'unavailable'
    let reply: Awaited<ReturnType<ControllerConnection['getBackupKey']>>
    try {
        reply = await connection.getBackupKey()
    } catch (error) {
        if (error instanceof ApiError && error.code === 'owner_required') {
            await store.clear(controllerId)
            return 'cleared'
        }
        if (error instanceof ApiError && error.code === 'unsupported_action') {
            return 'unavailable'
        }
        throw error
    }
    const privateKey = b64urlDecode(reply.privateKey)
    const publicKey = b64urlDecode(reply.publicKey)
    if (
        privateKey?.length !== 32 ||
        publicKey?.length !== 32 ||
        b64urlEncode(x25519PublicKey(privateKey)) !== b64urlEncode(publicKey)
    ) {
        throw new Error('The Controller sent a Backup key that does not match')
    }
    const key = { generation: reply.generation, privateKey }
    if (sameKey(await store.load(controllerId), key)) return 'unchanged'
    await store.save(controllerId, key)
    return 'stored'
}
