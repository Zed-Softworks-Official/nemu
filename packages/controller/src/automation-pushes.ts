import type { DeviceEvent } from '@nemu/protocol'

export function rereadsAutomationList(event: DeviceEvent): boolean {
    return (
        event.type === 'automationChanged' ||
        event.type === 'automationRunFinished' ||
        event.type === 'homeEventsMissed'
    )
}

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

export function rereadsAutomationAttention(event: DeviceEvent): boolean {
    return (
        rereadsAutomationList(event) ||
        event.type === 'automationAttentionChanged' ||
        event.type === 'homeTimezoneChanged'
    )
}

export function rereadsHomeTimezone(event: DeviceEvent): boolean {
    return (
        event.type === 'homeEventsMissed' ||
        event.type === 'homeTimezoneChanged'
    )
}

export function rereadsHomeLocation(event: DeviceEvent): boolean {
    return (
        event.type === 'homeEventsMissed' ||
        event.type === 'homeLocationChanged'
    )
}
