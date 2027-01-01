import type { DeviceState } from '@nemu/protocol'
import { finiteNumber, firstText } from './device-state.ts'

export const MAX_HUE = 359

export function normalizeHex(value: string): string | null {
    const digits = /^#?([0-9a-f]{6})$/i.exec(value.trim())?.[1]
    return digits ? `#${digits.toUpperCase()}` : null
}

export function hexFromHue(hue: number): string {
    return hueAndSaturationToHex(hue, 1)
}

export function hueFromHex(hex: string): number {
    const [r, g, b] = [1, 3, 5].map((at) =>
        Number.parseInt(hex.slice(at, at + 2), 16)
    ) as [number, number, number]
    const max = Math.max(r, g, b)
    const span = max - Math.min(r, g, b)
    if (span === 0) return 0
    const sector =
        max === r
            ? (g - b) / span
            : max === g
              ? (b - r) / span + 2
              : (r - g) / span + 4
    return Math.round(sector * 60 + 360) % 360
}

export function reportsColor(state: DeviceState): boolean {
    return (
        reportedHex(state) !== undefined ||
        (typeof state.color === 'object' && state.color !== null)
    )
}

export function colorReport(state: DeviceState): string {
    return JSON.stringify([state.color, state.hex, state.hue, state.saturation])
}

export function reportedHex(state: DeviceState): string | undefined {
    const direct = firstText(state.color, state.hex)
    if (direct) return normalizeHex(direct) ?? undefined
    if (typeof state.color === 'object' && state.color !== null) {
        const hex = hexOfColor(state.color as Record<string, unknown>)
        if (hex) return hex
    }
    const hue = finiteNumber(state.hue)
    const saturation = finiteNumber(state.saturation)
    return hue === undefined || saturation === undefined
        ? undefined
        : hueAndSaturationToHex(hue, saturation / 100)
}

function hexOfColor(color: Record<string, unknown>): string | undefined {
    if (typeof color.hex === 'string') {
        return normalizeHex(color.hex) ?? undefined
    }
    const read = (key: string) => finiteNumber(color[key])
    const [r, g, b] = [read('r'), read('g'), read('b')]
    if (r !== undefined && g !== undefined && b !== undefined) {
        const scale = Math.max(r, g, b) <= 1 ? 255 : 1
        return rgbToHex(r * scale, g * scale, b * scale)
    }
    const [hue, saturation] = [read('hue'), read('saturation')]
    if (hue !== undefined && saturation !== undefined) {
        return hueAndSaturationToHex(hue, saturation / 100)
    }
    const [h, s] = [read('h'), read('s')]
    if (h !== undefined && s !== undefined) {
        return hueAndSaturationToHex(h, s > 1 ? s / 100 : s)
    }
    const [x, y] = [read('x'), read('y')]
    return x === undefined || y === undefined ? undefined : xyToHex(x, y)
}

function rgbToHex(...channels: [number, number, number]): string {
    return `#${channels
        .map((channel) =>
            Math.min(255, Math.max(0, Math.round(channel)))
                .toString(16)
                .padStart(2, '0')
                .toUpperCase()
        )
        .join('')}`
}

function hueAndSaturationToHex(degrees: number, saturation: number): string {
    const hue = ((degrees % 360) + 360) % 360
    const channel = (offset: number) => {
        const k = (offset + hue / 60) % 6
        return 255 * (1 - saturation * Math.max(0, Math.min(k, 4 - k, 1)))
    }
    return rgbToHex(channel(5), channel(3), channel(1))
}

function xyToHex(x: number, y: number): string {
    if (y <= 0) return '#FFFFFF'
    const X = x / y
    const Z = (1 - x - y) / y
    const gamma = (value: number) =>
        value <= 0.003_130_8
            ? 12.92 * value
            : 1.055 * value ** (1 / 2.4) - 0.055
    const channels = [
        X * 1.656_492 - 0.354_851 - Z * 0.255_038,
        -X * 0.707_196 + 1.655_397 + Z * 0.036_152,
        X * 0.051_713 - 0.121_364 + Z * 1.011_53,
    ].map((value) => gamma(Math.max(0, value))) as [number, number, number]
    const scale = 255 / Math.max(...channels, 1e-6)
    return rgbToHex(
        channels[0] * scale,
        channels[1] * scale,
        channels[2] * scale
    )
}
