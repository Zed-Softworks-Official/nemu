/**
 * Which pushes call for which Automation, timezone and location reads: one
 * definition for every screen that re-reads. `homeEventsMissed` (NEM-440)
 * calls for every read, since any push may have been the one dropped.
 */
import type { DeviceEvent } from '@nemu/protocol'

/** The Automation list and its summaries (last run, needs attention). */
export function rereadsAutomationList(event: DeviceEvent): boolean {
    return (
        event.type === 'automationChanged' ||
        event.type === 'automationRunFinished' ||
        event.type === 'homeEventsMissed'
    )
}

/** One Automation: changed or deleted by anyone. */
export function rereadsAutomation(
    event: DeviceEvent,
    automationId: string
): boolean {
    return (
        event.type === 'homeEventsMissed' ||
        (event.type === 'automationChanged' &&
            event.automationId === automationId)
    )
}

/** One Automation's runs. */
export function rereadsAutomationRuns(
    event: DeviceEvent,
    automationId: string
): boolean {
    return (
        event.type === 'homeEventsMissed' ||
        (event.type === 'automationRunFinished' &&
            event.automationId === automationId)
    )
}

/** The attention summary behind the banners. */
export function rereadsAutomationAttention(event: DeviceEvent): boolean {
    return (
        rereadsAutomationList(event) ||
        event.type === 'automationAttentionChanged' ||
        event.type === 'homeTimezoneChanged'
    )
}

/** The Home timezone. */
export function rereadsHomeTimezone(event: DeviceEvent): boolean {
    return (
        event.type === 'homeEventsMissed' ||
        event.type === 'homeTimezoneChanged'
    )
}

/** The Home location. */
export function rereadsHomeLocation(event: DeviceEvent): boolean {
    return (
        event.type === 'homeEventsMissed' ||
        event.type === 'homeLocationChanged'
    )
}
