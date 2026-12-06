import {
    createSecretBackupKeyStore,
    createWebAccessClientKeyStore,
    openIndexedDbKeyDatabase,
} from '@nemu/controller'

/**
 * This browser's Access Client keys: non-extractable Web Crypto keys in
 * IndexedDB, one record per Home (ADR-0001). IndexedDB opens on first use,
 * so server rendering never touches it. Browsers that cannot make these keys,
 * or whose IndexedDB loses them (iOS Safari drops X25519 keys), cannot pair
 * (`supported()` is false; `generate` and `save` throw `unsupported_browser`).
 */
export const dashboardKeyStore = createWebAccessClientKeyStore()

const backupKeyDatabase = openIndexedDbKeyDatabase('nemu-backup-keys')

/**
 * This browser's copy of each Home's Backup key (ADR-0050), kept only while
 * the Account is an Owner there. Unlike the Access Client keys it must stay
 * readable, so a restore onto new hardware can pass it to the Controller.
 */
export const dashboardBackupKeyStore = createSecretBackupKeyStore({
    get: async (controllerId) => {
        const value = await backupKeyDatabase.get(controllerId)
        return typeof value === 'string' ? value : null
    },
    set: (controllerId, value) => backupKeyDatabase.put(controllerId, value),
    delete: (controllerId) => backupKeyDatabase.delete(controllerId),
})
