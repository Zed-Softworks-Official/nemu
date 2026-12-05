/**
 * Which Automation banners a viewer dismissed (NEM-422), kept on the client.
 */
import type { AttentionItem } from '@nemu/protocol'

/**
 * The banners this viewer dismissed, kept on the client. Keys are run ids
 * and Automation ids, unique across Homes, so one list serves every Home.
 */
export interface AttentionDismissalStore {
    load(): string[]
    save(keys: string[]): void
}

/** The most dismissals kept; the oldest go first. */
export const MAX_ATTENTION_DISMISSALS = 200

export function createMemoryAttentionDismissalStore(): AttentionDismissalStore {
    let keys: string[] = []
    return {
        load: () => [...keys],
        save: (next) => {
            keys = [...next]
        },
    }
}

/**
 * What dismisses a banner: its run (runs) or its Automation and reason
 * (needs attention). `null` for paused schedules, which can't be dismissed.
 */
export function attentionItemKey(item: AttentionItem): string | null {
    switch (item.kind) {
        case 'runFailed':
        case 'runSkipped':
            return `run:${item.runId}`
        case 'needsAttention':
            return `automation:${item.automationId}:${item.needsAttention.reason}`
        case 'schedulesPaused':
            return null
    }
}
