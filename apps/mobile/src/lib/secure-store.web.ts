import type { SecureKeyValueStore } from '~/lib/secure-store'

/**
 * expo-secure-store has no synchronous reads in a browser, so the web
 * target, used only to check mobile screens during development, keeps
 * credentials in localStorage. The dashboard is the shipped web client;
 * a production web build of this app refuses to start rather than keep
 * Access Client keys where any script on the origin can read them.
 */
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

/** Unused on the web; kept so callers share one import with the phone. */
export const KEY_OPTIONS = {}

const store = createDevWebStore(globalThis.localStorage, { dev: __DEV__ })

export const { getItem, setItem, deleteItemAsync } = store
