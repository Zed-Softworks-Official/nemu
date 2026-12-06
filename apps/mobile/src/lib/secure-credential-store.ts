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
import { isControllerId } from '@nemu/protocol/relay-crypto'
import * as SecureStore from 'expo-secure-store'

import type { MobileHome } from '~/components/home-session'
import type { HomeSubnetStore } from '~/lib/home-network'
import type { TypedAddressStore } from '~/lib/local-link-reach'

/** SecureStore keys allow only alphanumerics, `.`, `-`, and `_`. */
function secureSegment(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * Everything here is scoped to the signed-in Account: a second Account on the
 * same phone must not inherit the first one's Access Client or Homes.
 */
function accountKey(accountId: string, name: string): string {
    return `nemu.${secureSegment(accountId)}.${name}`
}

/**
 * Keys never leave this phone: not into iCloud or Google backups, and not
 * onto a new phone restored from one (ADR-0001). A restored phone pairs again.
 */
const KEY_OPTIONS: SecureStore.SecureStoreOptions = {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
}

/**
 * This phone's Access Client keys and Access grant, one record per Account
 * and Home, in the Keychain or Keystore. The crypto runs in JS on Hermes;
 * the operating system wraps the stored key bytes.
 *
 * A bearer token an alpha build kept for the Home is deleted when the Home
 * has no keys, so the phone asks to pair again and holds no token.
 */
export function createSecureAccessClientKeyStore(
    accountId: string
): AccessClientKeyStore {
    const keysKey = (controllerId: string) =>
        accountKey(
            accountId,
            `access-client-keys.${secureSegment(controllerId)}`
        )
    const legacyKey = (controllerId: string) =>
        accountKey(accountId, `access-client.${secureSegment(controllerId)}`)
    const store = createSecretAccessClientKeyStore({
        get: (controllerId) =>
            SecureStore.getItem(keysKey(controllerId), KEY_OPTIONS),
        set: (controllerId, value) =>
            SecureStore.setItem(keysKey(controllerId), value, KEY_OPTIONS),
        delete: (controllerId) =>
            SecureStore.deleteItemAsync(keysKey(controllerId), KEY_OPTIONS),
    })
    return {
        ...store,
        async load(controllerId) {
            const record = await store.load(controllerId)
            if (!record) {
                void SecureStore.deleteItemAsync(legacyKey(controllerId)).catch(
                    () => {}
                )
            }
            return record
        },
    }
}

/**
 * This phone's copy of each Home's Backup key (ADR-0050), kept only while
 * this Account is an Owner there, in the Keychain or Keystore beside the
 * Access Client keys and never in a device backup.
 */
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

/** The selected Home is an identity reference, kept beside credentials. */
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

/** Each Home's remembered subnet: a network hint that stays on this phone. */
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

/** The IP address typed for each Home: it stays on this phone. */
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

/** Where each Home's Local link last opened, on this phone. */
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
                last.kind === update.kind &&
                last.expectedUntil === update.expectedUntil &&
                last.platformVersion === update.platformVersion &&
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

/**
 * The last Home list from the cloud: identity references only, so a paired
 * phone can still open its Home and use LAN while the internet is down.
 */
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

/**
 * Homes cached from before ADR-0041 name Controller IDs their Controllers
 * have since re-derived. Deletes their keys and drops them from the cached
 * Home list and the active Home, so the phone pairs again. The secure store
 * can't list its keys, so the cached Home list is the index: call this
 * before the list is replaced from the cloud. It rewrites the list before
 * it first awaits.
 */
export async function forgetOldControllerIds(accountId: string): Promise<void> {
    const homeList = createSecureHomeListStore(accountId)
    const homes = homeList.get() ?? []
    const activeHome = createSecureActiveHomeStore(accountId)
    const active = activeHome.get()
    const oldIds = new Set(
        [...homes.map((home) => home.controllerId), active].filter(
            (id): id is string => id !== null && !isControllerId(id)
        )
    )
    if (oldIds.size === 0) return
    homeList.set(homes.filter((home) => !oldIds.has(home.controllerId)))
    if (active !== null && oldIds.has(active)) activeHome.clear()
    const keyStore = createSecureAccessClientKeyStore(accountId)
    for (const controllerId of oldIds) {
        await keyStore.clear(controllerId)
    }
}

/** The Automation banners this Account dismissed on this phone (NEM-422). */
export function createSecureAttentionDismissalStore(
    accountId: string
): AttentionDismissalStore {
    const key = accountKey(accountId, 'dismissed-automation-banners')
    return textAttentionDismissalStore(
        () => SecureStore.getItem(key),
        (text) => SecureStore.setItem(key, text)
    )
}
