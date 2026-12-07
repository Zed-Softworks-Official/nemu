import * as SecureStore from 'expo-secure-store'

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
