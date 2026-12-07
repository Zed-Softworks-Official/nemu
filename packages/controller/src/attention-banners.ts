import type { AttentionItem } from '@nemu/protocol'
import {
    instantText,
    needsAttentionReason,
    skipReasonText,
} from './automation-text.ts'

export interface AttentionDismissalStore {
    load(): string[]
    save(keys: string[]): void
}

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

export function textAttentionDismissalStore(
    read: () => string | null,
    write: (text: string) => void
): AttentionDismissalStore {
    return {
        load: () => {
            try {
                const parsed: unknown = JSON.parse(read() ?? '[]')
                return Array.isArray(parsed)
                    ? parsed.filter((key) => typeof key === 'string')
                    : []
            } catch {
                return []
            }
        },
        save: (keys) => write(JSON.stringify(keys)),
    }
}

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

export function keptDismissals(
    dismissed: readonly string[],
    changed: ReadonlySet<string>,
    items: readonly AttentionItem[]
): string[] {
    const stillNeeding = new Set(
        items.flatMap((item) =>
            item.kind === 'needsAttention' ? [item.automationId] : []
        )
    )
    return dismissed.filter((key) => {
        const [kind, automationId] = key.split(':')
        return (
            kind !== 'automation' ||
            automationId === undefined ||
            !changed.has(automationId) ||
            stillNeeding.has(automationId)
        )
    })
}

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
                detail: needsAttentionReason(item.needsAttention),
            }
    }
}
