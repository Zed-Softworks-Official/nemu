import type { BackupKeySeenStore } from '@nemu/controller'

import * as SecureStore from '~/lib/secure-store'

const PREFIX = 'nemu.backupKeySeen.'

export function phoneBackupKeySeenStore(): BackupKeySeenStore {
    return {
        load: (controllerId) => {
            const generation = Number(
                SecureStore.getItem(`${PREFIX}${controllerId}`)
            )
            return Number.isInteger(generation) && generation > 0
                ? generation
                : null
        },
        save: (controllerId, generation) => {
            SecureStore.setItem(`${PREFIX}${controllerId}`, String(generation))
        },
    }
}
