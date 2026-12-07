import type { AttentionItem, AutomationAttention } from '@nemu/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
    type AttentionDismissalStore,
    attentionItemKey,
    keptDismissals,
    MAX_ATTENTION_DISMISSALS,
} from './attention-banners.ts'
import { rereadsAutomationAttention } from './automation-pushes.ts'
import { useController, useControllerSession } from './provider.tsx'

const EMPTY: AutomationAttention = { items: [], timezone: null }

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
        if (!session || !supported) {
            setAttention(EMPTY)
            return
        }
        let current = true
        let changed = new Set<string>()
        const read = () => {
            const since = changed
            changed = new Set()
            getAutomationAttention().then(
                (next) => {
                    if (!current) return
                    setAttention(next)
                    if (since.size === 0) return
                    setDismissed((was) => {
                        const kept = keptDismissals(was, since, next.items)
                        if (kept.length === was.length) return was
                        store.save(kept)
                        return kept
                    })
                },
                () => {
                    for (const id of since) changed.add(id)
                }
            )
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            if (event.type === 'automationChanged') {
                changed.add(event.automationId)
            }
            if (rereadsAutomationAttention(event)) read()
        })
        read()
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getAutomationAttention, session, store, supported])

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
