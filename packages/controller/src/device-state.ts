import type { Device, DeviceState } from '@nemu/protocol'

export type DeviceOutlet = {
    id: string
    name: string
    on: boolean | undefined
}

export function finiteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value)
        ? value
        : undefined
}

export function firstText(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') {
            return value.trim()
        }
    }
    return undefined
}

export function onOff(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') return value
    if (typeof value !== 'string') return undefined
    const lower = value.trim().toLowerCase()
    if (lower === 'on') return true
    if (lower === 'off') return false
    return undefined
}

export function sentenceCase(value: string): string {
    const words = value.replaceAll('_', ' ').toLowerCase()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

export function deviceOutlets({
    state,
}: Pick<Device, 'state'>): DeviceOutlet[] {
    if (!Array.isArray(state?.outlets)) return []
    return state.outlets.flatMap((item: unknown) => {
        if (typeof item !== 'object' || item === null) return []
        const outlet = item as Record<string, unknown>
        const id = typeof outlet.id === 'number' ? String(outlet.id) : outlet.id
        if (typeof id !== 'string') return []
        return [
            {
                id,
                name: firstText(outlet.name) ?? `Outlet ${id}`,
                on: onOff(outlet.state),
            },
        ]
    })
}

export function reportedPower(state: DeviceState): boolean | undefined {
    return (
        onOff(state.state) ??
        onOff(state.on) ??
        onOff(state.enabled) ??
        onOff(state.power)
    )
}
