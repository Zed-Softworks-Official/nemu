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

export function useStateFields(): StateFieldsRead & { reload: () => void } {
    const { listDeviceStateFields } = useController()
    const [read, setRead] = useState<StateFieldsRead>({ state: 'loading' })
    const latestRead = useRef<object | null>(null)
    const reload = useCallback(() => {
        const started = {}
        latestRead.current = started
        setRead((was) => (was.state === 'failed' ? { state: 'loading' } : was))
        listDeviceStateFields().then(
            (devices) => {
                if (latestRead.current === started) {
                    setRead({
                        state: 'loaded',
                        fields: fieldsByDevice(devices),
                    })
                }
            },
            (error) => {
                if (latestRead.current === started) {
                    setRead({ state: 'failed', error })
                }
            }
        )
    }, [listDeviceStateFields])
    useEffect(() => {
        reload()
        return () => {
            latestRead.current = null
        }
    }, [reload])
    return useMemo(() => ({ ...read, reload }), [read, reload])
}

export function useStateFieldsIfAny():
    | ReadonlyMap<string, StateField[]>
    | undefined {
    const read = useStateFields()
    return read.state === 'loaded' ? read.fields : undefined
}

export type SunDirection = 'at' | 'before' | 'after'

function sunDirection(offsetMinutes: number): SunDirection {
    if (offsetMinutes < 0) return 'before'
    return offsetMinutes > 0 ? 'after' : 'at'
}

function signedOffset(direction: SunDirection, minutes: number): number {
    if (direction === 'at') return 0
    return direction === 'before' ? 0 - minutes : minutes
}

export function useSunOffset(
    offsetMinutes: number,
    onChange: (offsetMinutes: number) => void
): {
    direction: SunDirection
    minutes: number
    changeDirection: (direction: SunDirection) => void
    changeMinutes: (minutes: number | null) => void
} {
    const [chosen, setChosen] = useState({
        direction: sunDirection(offsetMinutes),
        offsetMinutes,
    })
    const direction = Object.is(chosen.offsetMinutes, offsetMinutes)
        ? chosen.direction
        : sunDirection(offsetMinutes)
    const minutes = Math.abs(offsetMinutes)
    const change = (next: SunDirection, value: number) => {
        const offset = signedOffset(next, value)
        setChosen({ direction: next, offsetMinutes: offset })
        onChange(offset)
    }
    return {
        direction,
        minutes,
        changeDirection: (next) => change(next, minutes),
        changeMinutes: (value) =>
            change(direction, Math.abs(value ?? Number.NaN)),
    }
}

export type EditConflict = 'changed' | 'deleted' | null

function useEditConflict(automation: Automation | undefined): {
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
    changed: boolean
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
    const [opened, setOpened] = useState(draft)
    const [saving, setSaving] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const { conflict, ownSave, loadTheirs } = useEditConflict(automation)
    const problems = useMemo(
        () => automationProblems(draft, context),
        [draft, context]
    )

    const changed = useMemo(
        () => JSON.stringify(draft) !== JSON.stringify(opened),
        [draft, opened]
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
            const theirs = draftFrom(await loadTheirs(), context)
            setOpened(theirs)
            setDraft(theirs)
        } catch (cause) {
            setRefusal(refusalText(cause, context))
        }
    }

    return {
        draft,
        changed,
        change,
        problems,
        conflict,
        saving,
        refusal,
        save,
        startFromTheirs,
    }
}
