import type { SecureKeyValueStore } from '~/lib/secure-store'

export function createDevWebStore(
    storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    { dev }: { dev: boolean }
): SecureKeyValueStore {
    if (!dev) {
        throw new Error(
            'The Nemu mobile web target is for development only. Use the dashboard on the web.'
        )
    }
    return {
        getItem: (key) => storage.getItem(key),
        setItem: (key, value) => storage.setItem(key, value),
        deleteItemAsync: async (key) => storage.removeItem(key),
    }
}

export const KEY_OPTIONS = {}

const store = createDevWebStore(globalThis.localStorage, { dev: __DEV__ })

export const { getItem, setItem, deleteItemAsync } = store
