import * as SecureStore from 'expo-secure-store'

/**
 * The synchronous key-value store under `secure-credential-store`. On a
 * phone it is the Keychain or Keystore; the web target, which is for
 * development only, gets `secure-store.web.ts` instead.
 */
export type SecureKeyValueStore = {
    getItem(
        key: string,
        options?: SecureStore.SecureStoreOptions
    ): string | null
    setItem(
        key: string,
        value: string,
        options?: SecureStore.SecureStoreOptions
    ): void
    deleteItemAsync(
        key: string,
        options?: SecureStore.SecureStoreOptions
    ): Promise<void>
}

/**
 * Keys never leave this phone: not into iCloud or Google backups, and not
 * onto a new phone restored from one (ADR-0001). A restored phone pairs again.
 */
export const KEY_OPTIONS: SecureStore.SecureStoreOptions = {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
}

const store: SecureKeyValueStore = {
    getItem: (key, options) => SecureStore.getItem(key, options),
    setItem: (key, value, options) => SecureStore.setItem(key, value, options),
    deleteItemAsync: (key, options) =>
        SecureStore.deleteItemAsync(key, options),
}

export const { getItem, setItem, deleteItemAsync } = store
