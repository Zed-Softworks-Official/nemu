import {
    ApiError,
    AUTOMATION_ERROR_CODES,
    type Automation,
    type AutomationInput,
    type StateField,
} from '@nemu/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    type AutomationContext,
    automationProblems,
    fieldsByDevice,
    refusalText,
} from './automation-checks.ts'
import { draftFrom } from './automation-draft.ts'
import { rereadsAutomation } from './automation-pushes.ts'
import { useController } from './provider.tsx'

export type StateFieldsRead =
    | { state: 'loading' }
    | { state: 'loaded'; fields: ReadonlyMap<string, StateField[]> }
    | { state: 'failed'; error: unknown }

export function useStateFields(): StateFieldsRead {
    const { listDeviceStateFields } = useController()
    const [read, setRead] = useState<StateFieldsRead>({ state: 'loading' })
    useEffect(() => {
        let current = true
        listDeviceStateFields().then(
            (devices) => {
                if (current) {
                    setRead({
                        state: 'loaded',
                        fields: fieldsByDevice(devices),
                    })
                }
            },
            (error) => {
                if (current) setRead({ state: 'failed', error })
            }
        )
        return () => {
            current = false
        }
    }, [listDeviceStateFields])
    return read
}

export function useStateFieldsIfAny():
    | ReadonlyMap<string, StateField[]>
    | undefined {
    const read = useStateFields()
    return read.state === 'loaded' ? read.fields : undefined
}

export type EditConflict = 'changed' | 'deleted' | null

export function useEditConflict(automation: Automation | undefined): {
    conflict: EditConflict
    ownSave: { current: boolean }
    loadTheirs: () => Promise<Automation>
} {
    const { connection, getAutomation } = useController()
    const [conflict, setConflict] = useState<EditConflict>(null)
    const ownSave = useRef(false)
    const automationId = automation?.id
    const openedAt = useRef(automation?.updatedAt)
    useEffect(() => {
        if (!automationId) return
        let current = true
        const recheck = () => {
            getAutomation(automationId).then(
                (theirs) => {
                    if (
                        current &&
                        !ownSave.current &&
                        theirs.updatedAt !== openedAt.current
                    ) {
                        setConflict('changed')
                    }
                },
                (cause) => {
                    if (
                        current &&
                        !ownSave.current &&
                        cause instanceof ApiError &&
                        cause.code === AUTOMATION_ERROR_CODES.notFound
                    ) {
                        setConflict('deleted')
                    }
                }
            )
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            if (ownSave.current || !rereadsAutomation(event, automationId)) {
                return
            }
            if (event.type === 'automationChanged') {
                setConflict(event.change === 'deleted' ? 'deleted' : 'changed')
            } else {
                recheck()
            }
        })
        return () => {
            current = false
            unsubscribe()
        }
    }, [automationId, connection, getAutomation])
    const loadTheirs = useCallback(async () => {
        if (!automationId) throw new Error('There is no Automation to load.')
        const theirs = await getAutomation(automationId)
        openedAt.current = theirs.updatedAt
        setConflict(null)
        return theirs
    }, [automationId, getAutomation])
    return { conflict, ownSave, loadTheirs }
}

export function useAutomationDraft(
    automation: Automation | undefined,
    context: AutomationContext,
    onSaved: (saved: Automation) => void
): {
    draft: AutomationInput
    change: (next: Partial<AutomationInput>) => void
    problems: string[]
    conflict: EditConflict
    saving: boolean
    refusal: string | null
    save: () => Promise<void>
    startFromTheirs: () => Promise<void>
} {
    const { createAutomation, updateAutomation } = useController()
    const [draft, setDraft] = useState<AutomationInput>(() =>
        draftFrom(automation, context)
    )
    const [saving, setSaving] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const { conflict, ownSave, loadTheirs } = useEditConflict(automation)
    const problems = useMemo(
        () => automationProblems(draft, context),
        [draft, context]
    )

    const change = useCallback((next: Partial<AutomationInput>) => {
        setRefusal(null)
        setDraft((was) => ({ ...was, ...next }))
    }, [])

    const save = async () => {
        if (problems.length > 0 || conflict === 'deleted') return
        setSaving(true)
        setRefusal(null)
        ownSave.current = true
        try {
            const input = { ...draft, name: draft.name.trim() }
            onSaved(
                automation
                    ? await updateAutomation(automation.id, input)
                    : await createAutomation(input)
            )
        } catch (cause) {
            ownSave.current = false
            setRefusal(refusalText(cause, context))
            setSaving(false)
        }
    }

    const startFromTheirs = async () => {
        setRefusal(null)
        try {
            setDraft(draftFrom(await loadTheirs(), context))
        } catch (cause) {
            setRefusal(refusalText(cause, context))
        }
    }

    return {
        draft,
        change,
        problems,
        conflict,
        saving,
        refusal,
        save,
        startFromTheirs,
    }
}
