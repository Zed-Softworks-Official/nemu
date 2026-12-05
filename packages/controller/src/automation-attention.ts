/**
 * The Automation attention summary for in-app banners (NEM-422): read when
 * the session announces Automations, read again on every Automation push,
 * Home timezone change, missed Home events (`homeEventsMissed`) and new
 * connection, with the banners this viewer dismissed left out.
 */
import type { AttentionItem, AutomationAttention } from '@nemu/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
    type AttentionDismissalStore,
    attentionItemKey,
    MAX_ATTENTION_DISMISSALS,
} from './attention-banners.ts'
import { useController, useControllerSession } from './provider.tsx'

const REFRESHING_PUSHES = new Set([
    'automationChanged',
    'automationRunFinished',
    'automationAttentionChanged',
    'homeTimezoneChanged',
    'homeEventsMissed',
])

const EMPTY: AutomationAttention = { items: [], timezone: null }

/**
 * The attention items to show as banners, and the Home timezone to show
 * their times in: empty while the Controller is unknown or doesn't announce
 * Automations, and while the first read is out. A failed read keeps what
 * was shown.
 */
export function useAutomationAttention(store: AttentionDismissalStore): {
    items: AttentionItem[]
    timezone: string | null
    dismiss: (item: AttentionItem) => void
} {
    const { connection, getAutomationAttention } = useController()
    const session = useControllerSession()
    const supported = session?.features.includes('automations') === true
    const [attention, setAttention] = useState<AutomationAttention>(EMPTY)
    const [dismissed, setDismissed] = useState<string[]>(() => store.load())

    useEffect(() => setDismissed(store.load()), [store])

    useEffect(() => {
        // `session` changes with each connection, so a reconnect reads again
        // and catches pushes lost while away.
        if (!session || !supported) {
            setAttention(EMPTY)
            return
        }
        let current = true
        const read = () => {
            getAutomationAttention().then(
                (next) => {
                    if (current) setAttention(next)
                },
                () => {}
            )
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            if (REFRESHING_PUSHES.has(event.type)) read()
        })
        read()
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getAutomationAttention, session, supported])

    const dismiss = useCallback(
        (item: AttentionItem) => {
            const key = attentionItemKey(item)
            if (key === null) return
            setDismissed((was) => {
                if (was.includes(key)) return was
                const next = [...was, key].slice(-MAX_ATTENTION_DISMISSALS)
                store.save(next)
                return next
            })
        },
        [store]
    )

    const visible = useMemo(
        () =>
            attention.items.filter((item) => {
                const key = attentionItemKey(item)
                return key === null || !dismissed.includes(key)
            }),
        [attention, dismissed]
    )
    return { items: visible, timezone: attention.timezone, dismiss }
}
