/**
 * Automation banners (NEM-422): what each attention item says, and which
 * ones a viewer dismissed, kept on the client.
 */
import type { AttentionItem } from '@nemu/protocol'
import {
    instantText,
    needsAttentionText,
    skipReasonText,
} from './automation-text.ts'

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

/**
 * What a banner says. Times are in the Home timezone (`timezone`, from the
 * attention summary), or UTC until one is set.
 */
export function attentionBannerText(
    item: AttentionItem,
    timezone: string | null
): {
    title: string
    detail: string
} {
    switch (item.kind) {
        case 'schedulesPaused':
            return {
                title: 'Schedules are paused',
                detail: `The Controller's clock isn't synchronized, so Automations won't run on their schedules until it is. Check that the Controller is online.${
                    item.since
                        ? ` Paused since ${instantText(item.since, timezone)}.`
                        : ''
                }`,
            }
        case 'runFailed':
            return item.outcome === 'failed'
                ? {
                      title: `${item.automationName} failed`,
                      detail: `Its last run failed on ${instantText(item.at, timezone)}: none of its Devices did what it asked.`,
                  }
                : {
                      title: `${item.automationName} partly failed`,
                      detail: `Its last run partly failed on ${instantText(item.at, timezone)}: some of its Devices did not do what it asked.`,
                  }
        case 'runSkipped':
            return {
                title: `${item.automationName} was skipped`,
                detail: `Its last run on ${instantText(item.at, timezone)} was skipped because ${skipReasonText(item.skipReason)}.`,
            }
        case 'needsAttention':
            return {
                title: `${item.automationName} needs attention`,
                detail: needsAttentionText(item.needsAttention).replace(
                    /^Needs attention: /,
                    ''
                ),
            }
    }
}
