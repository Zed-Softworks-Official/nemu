/**
 * React hooks the dashboard's and the mobile app's Automation screens
 * share. Tested through each app's Automation screens.
 */
import { ApiError, type Automation, type StateField } from '@nemu/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { fieldsByDevice } from './automation-checks.ts'
import { useController } from './provider.tsx'

export type StateFieldsRead =
    | { state: 'loading' }
    | { state: 'loaded'; fields: ReadonlyMap<string, StateField[]> }
    | { state: 'failed'; error: unknown }

/**
 * Each Device's state fields, by Device id: what the editor offers, and the
 * units and words summaries show. Read once per connection.
 */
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

/** The fields once read; summaries read fine without them, just without units. */
export function useStateFieldsIfAny():
    | ReadonlyMap<string, StateField[]>
    | undefined {
    const read = useStateFields()
    return read.state === 'loaded' ? read.fields : undefined
}

export type EditConflict = 'changed' | 'deleted' | null

/**
 * Whether the Automation being edited was changed or deleted by someone
 * else since the editor opened. Set `ownSave` before saving: pushes after
 * that are this editor's own. `loadTheirs` reads their version and clears
 * the warning, for the editor to start again from it. When Core says pushes
 * were dropped (`homeEventsMissed`), it re-reads the Automation and compares
 * it with the version the editor opened with (or last loaded).
 */
export function useEditConflict(automation: Automation | undefined): {
    conflict: EditConflict
    ownSave: { current: boolean }
    loadTheirs: () => Promise<Automation>
} {
    const { connection, getAutomation } = useController()
    const [conflict, setConflict] = useState<EditConflict>(null)
    const ownSave = useRef(false)
    const automationId = automation?.id
    // When the version the editor works from was last changed.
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
                        cause.code === 'automation_not_found'
                    ) {
                        setConflict('deleted')
                    }
                }
            )
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            if (ownSave.current) return
            if (event.type === 'homeEventsMissed') {
                recheck()
                return
            }
            if (
                event.type !== 'automationChanged' ||
                event.automationId !== automationId
            ) {
                return
            }
            setConflict(event.change === 'deleted' ? 'deleted' : 'changed')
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
