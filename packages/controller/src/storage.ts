import { isControllerId } from '@nemu/protocol/relay-crypto'
import {
    type AttentionDismissalStore,
    createMemoryAttentionDismissalStore,
    textAttentionDismissalStore,
} from './attention-banners.ts'
import {
    type BackupKeySeenStore,
    createMemoryBackupKeySeenStore,
} from './backups.ts'
import {
    createMemoryUpdateMemoryStore,
    lastSeenUpdateSchema,
    type UpdateMemoryStore,
} from './update-follower.ts'

/**
 * The dashboard's remembered Home: which Controller it last used. Not a
 * credential; Access Client keys live in their own store
 * (`access-client-keys.ts`).
 */
const CONTROLLER_ID_KEY = 'nemu.controller.id'
/** Where alpha builds kept bearer tokens (NEM-131 retired them). */
const LEGACY_TOKEN_KEY = 'nemu.controller.clientToken'
const LEGACY_CREDENTIAL_KEY_PREFIX = 'nemu.controller.credential.'
const LAST_SEEN_UPDATE_KEY_PREFIX = 'nemu.controller.update.'
const BACKUP_KEY_SEEN_KEY_PREFIX = 'nemu.controller.backupKeySeen.'

function canUseStorage(): boolean {
    return typeof window !== 'undefined' && typeof localStorage !== 'undefined'
}

export function getRememberedControllerId(): string | null {
    if (!canUseStorage()) return null
    const controllerId = localStorage.getItem(CONTROLLER_ID_KEY)
    if (controllerId === null || isControllerId(controllerId)) {
        return controllerId
    }
    // A Home remembered from before ADR-0041: pair again.
    localStorage.removeItem(CONTROLLER_ID_KEY)
    return null
}

export function setRememberedControllerId(controllerId: string): void {
    if (!canUseStorage()) return
    localStorage.setItem(CONTROLLER_ID_KEY, controllerId)
}

export function clearRememberedControllerId(): void {
    if (!canUseStorage()) return
    localStorage.removeItem(CONTROLLER_ID_KEY)
}

/**
 * Deletes every bearer token an alpha build left in this browser. They no
 * longer work, and nothing reads them.
 */
export function discardLegacyClientTokens(): void {
    if (!canUseStorage()) return
    localStorage.removeItem(LEGACY_TOKEN_KEY)
    const legacy: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i)
        if (key?.startsWith(LEGACY_CREDENTIAL_KEY_PREFIX)) legacy.push(key)
    }
    for (const key of legacy) localStorage.removeItem(key)
}

/** The last-seen Update in `localStorage`, or in memory where there is none. */
export function webUpdateMemoryStore(): UpdateMemoryStore {
    if (!canUseStorage()) return createMemoryUpdateMemoryStore()
    const key = (controllerId: string) =>
        `${LAST_SEEN_UPDATE_KEY_PREFIX}${controllerId}`
    return {
        load: async (controllerId) => {
            const raw = localStorage.getItem(key(controllerId))
            if (raw === null) return null
            try {
                return lastSeenUpdateSchema.parse(JSON.parse(raw))
            } catch {
                localStorage.removeItem(key(controllerId))
                return null
            }
        },
        save: async (controllerId, update) => {
            if (update) {
                localStorage.setItem(key(controllerId), JSON.stringify(update))
            } else {
                localStorage.removeItem(key(controllerId))
            }
        },
    }
}

const ATTENTION_DISMISSALS_KEY = 'nemu.automations.dismissedBanners'

/** The Automation banners this browser dismissed, in `localStorage`. */
export function webAttentionDismissalStore(): AttentionDismissalStore {
    if (!canUseStorage()) return createMemoryAttentionDismissalStore()
    return textAttentionDismissalStore(
        () => localStorage.getItem(ATTENTION_DISMISSALS_KEY),
        (text) => localStorage.setItem(ATTENTION_DISMISSALS_KEY, text)
    )
}

/** The Backup key generation this browser last saw of each Home, in `localStorage`. */
export function webBackupKeySeenStore(): BackupKeySeenStore {
    if (!canUseStorage()) return createMemoryBackupKeySeenStore()
    const key = (controllerId: string) =>
        `${BACKUP_KEY_SEEN_KEY_PREFIX}${controllerId}`
    return {
        load: (controllerId) => {
            const generation = Number(localStorage.getItem(key(controllerId)))
            return Number.isInteger(generation) && generation > 0
                ? generation
                : null
        },
        save: (controllerId, generation) => {
            localStorage.setItem(key(controllerId), String(generation))
        },
    }
}
