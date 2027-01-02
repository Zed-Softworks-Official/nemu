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
import { lastSeenUpdateSchema } from './followed-update.ts'
import {
    createMemoryUpdateMemoryStore,
    type UpdateMemoryStore,
} from './update-follower.ts'

const CONTROLLER_ID_KEY = 'nemu.controller.id'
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
const FALLBACK_DISMISSALS_KEY = 'nemu.updates.dismissedFallbacks'

export function webAttentionDismissalStore(): AttentionDismissalStore {
    return webDismissalStore(ATTENTION_DISMISSALS_KEY)
}

export function webFallbackDismissalStore(): AttentionDismissalStore {
    return webDismissalStore(FALLBACK_DISMISSALS_KEY)
}

function webDismissalStore(key: string): AttentionDismissalStore {
    if (!canUseStorage()) return createMemoryAttentionDismissalStore()
    return textAttentionDismissalStore(
        () => localStorage.getItem(key),
        (text) => localStorage.setItem(key, text)
    )
}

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
