import type { BackupKeySeenStore } from '@nemu/controller'

import * as SecureStore from '~/lib/secure-store'

const PREFIX = 'nemu.backupKeySeen.'

/**
 * The newest Backup key generation this phone has seen of each Home, kept
 * on the phone so the Backup key changed notice shows once
 * (`backupKeyChangedSinceSeen`). Only a generation number, no key.
 */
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
