import {
    createSecretBackupKeyStore,
    createWebAccessClientKeyStore,
    openIndexedDbKeyDatabase,
} from '@nemu/controller'

export const dashboardKeyStore = createWebAccessClientKeyStore()

const backupKeyDatabase = openIndexedDbKeyDatabase('nemu-backup-keys')

export const dashboardBackupKeyStore = createSecretBackupKeyStore({
    get: async (controllerId) => {
        const value = await backupKeyDatabase.get(controllerId)
        return typeof value === 'string' ? value : null
    },
    set: (controllerId, value) => backupKeyDatabase.put(controllerId, value),
    delete: (controllerId) => backupKeyDatabase.delete(controllerId),
})
