import {
    type AccessClientKeyStore,
    type AttentionDismissalStore,
    type BackupKeyStore,
    createSecretAccessClientKeyStore,
    createSecretBackupKeyStore,
    type LastSeenUpdate,
    lastSeenUpdateSchema,
    textAttentionDismissalStore,
    type UpdateMemoryStore,
} from '@nemu/controller'
import type { MobileHome } from '~/components/home-session'
import type { HomeSubnetStore } from '~/lib/home-network'
import type { TypedAddressStore } from '~/lib/local-link-reach'
import * as SecureStore from '~/lib/secure-store'

function secureSegment(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]/g, '_')
}

function accountKey(accountId: string, name: string): string {
    return `nemu.${secureSegment(accountId)}.${name}`
}

const { KEY_OPTIONS } = SecureStore

export function createSecureAccessClientKeyStore(
    accountId: string
): AccessClientKeyStore {
    const keysKey = (controllerId: string) =>
        accountKey(
            accountId,
            `access-client-keys.${secureSegment(controllerId)}`
        )
    return createSecretAccessClientKeyStore({
        get: (controllerId) =>
            SecureStore.getItem(keysKey(controllerId), KEY_OPTIONS),
        set: (controllerId, value) =>
            SecureStore.setItem(keysKey(controllerId), value, KEY_OPTIONS),
        delete: (controllerId) =>
            SecureStore.deleteItemAsync(keysKey(controllerId), KEY_OPTIONS),
    })
}

export function createSecureBackupKeyStore(accountId: string): BackupKeyStore {
    const key = (controllerId: string) =>
        accountKey(accountId, `backup-key.${secureSegment(controllerId)}`)
    return createSecretBackupKeyStore({
        get: (controllerId) =>
            SecureStore.getItem(key(controllerId), KEY_OPTIONS),
        set: (controllerId, value) =>
            SecureStore.setItem(key(controllerId), value, KEY_OPTIONS),
        delete: (controllerId) =>
            SecureStore.deleteItemAsync(key(controllerId), KEY_OPTIONS),
    })
}

export type ActiveHomeStore = {
    get(): string | null
    set(controllerId: string): void
    clear(): void
}

export function createSecureActiveHomeStore(
    accountId: string
): ActiveHomeStore {
    const key = accountKey(accountId, 'active-home')
    let cached: string | null | undefined
    return {
        get() {
            if (cached === undefined) {
                cached = SecureStore.getItem(key)
            }
            return cached
        },
        set(controllerId) {
            SecureStore.setItem(key, controllerId)
            cached = controllerId
        },
        clear() {
            cached = null
            void SecureStore.deleteItemAsync(key)
        },
    }
}

export function createSecureHomeSubnetStore(
    accountId: string
): HomeSubnetStore {
    const key = (controllerId: string) =>
        accountKey(accountId, `home-subnet.${secureSegment(controllerId)}`)
    return {
        get: (controllerId) => SecureStore.getItem(key(controllerId)),
        set(controllerId, subnet) {
            SecureStore.setItem(key(controllerId), subnet)
        },
        clear(controllerId) {
            void SecureStore.deleteItemAsync(key(controllerId))
        },
    }
}

export function createSecureTypedAddressStore(
    accountId: string
): TypedAddressStore {
    const key = (controllerId: string) =>
        accountKey(accountId, `home-address.${secureSegment(controllerId)}`)
    return {
        get: (controllerId) => SecureStore.getItem(key(controllerId)),
        set(controllerId, address) {
            SecureStore.setItem(key(controllerId), address)
        },
        clear(controllerId) {
            void SecureStore.deleteItemAsync(key(controllerId))
        },
    }
}

export function createSecureLastHostStore(
    accountId: string
): TypedAddressStore {
    const key = (controllerId: string) =>
        accountKey(accountId, `last-host.${secureSegment(controllerId)}`)
    return {
        get: (controllerId) => SecureStore.getItem(key(controllerId)),
        set(controllerId, host) {
            SecureStore.setItem(key(controllerId), host)
        },
        clear(controllerId) {
            void SecureStore.deleteItemAsync(key(controllerId))
        },
    }
}

const UPDATE_MEMORY_WRITE_EVERY_MS = 60_000

function sameButForHeardAt(a: LastSeenUpdate, b: LastSeenUpdate): boolean {
    return (
        JSON.stringify({ ...a, heardAt: 0 }) ===
        JSON.stringify({ ...b, heardAt: 0 })
    )
}

export function createSecureUpdateMemoryStore(
    accountId: string
): UpdateMemoryStore {
    const key = (controllerId: string) =>
        accountKey(accountId, `last-update.${secureSegment(controllerId)}`)
    const written = new Map<string, LastSeenUpdate | null>()
    return {
        async load(controllerId) {
            const raw = SecureStore.getItem(key(controllerId))
            if (!raw) return null
            try {
                const parsed = lastSeenUpdateSchema.safeParse(JSON.parse(raw))
                return parsed.success ? parsed.data : null
            } catch {
                return null
            }
        },
        async save(controllerId, update) {
            const last = written.get(controllerId)
            const fresh =
                update !== null &&
                last != null &&
                sameButForHeardAt(last, update) &&
                update.heardAt - last.heardAt < UPDATE_MEMORY_WRITE_EVERY_MS
            if (fresh || (update === null && last === null)) return
            written.set(controllerId, update)
            if (update) {
                SecureStore.setItem(key(controllerId), JSON.stringify(update))
            } else {
                await SecureStore.deleteItemAsync(key(controllerId))
            }
        },
    }
}

export type HomeListStore = {
    get(): MobileHome[] | null
    set(homes: MobileHome[]): void
}

export function createSecureHomeListStore(accountId: string): HomeListStore {
    const key = accountKey(accountId, 'homes')
    return {
        get() {
            const raw = SecureStore.getItem(key)
            if (!raw) return null
            try {
                const parsed: unknown = JSON.parse(raw)
                return Array.isArray(parsed) ? (parsed as MobileHome[]) : null
            } catch {
                return null
            }
        },
        set(homes) {
            SecureStore.setItem(key, JSON.stringify(homes))
        },
    }
}

export function createSecureAttentionDismissalStore(
    accountId: string
): AttentionDismissalStore {
    return secureDismissalStore(
        accountKey(accountId, 'dismissed-automation-banners')
    )
}

export function createSecureFallbackDismissalStore(
    accountId: string
): AttentionDismissalStore {
    return secureDismissalStore(
        accountKey(accountId, 'dismissed-update-fallbacks')
    )
}

function secureDismissalStore(key: string): AttentionDismissalStore {
    return textAttentionDismissalStore(
        () => SecureStore.getItem(key),
        (text) => SecureStore.setItem(key, text)
    )
}
