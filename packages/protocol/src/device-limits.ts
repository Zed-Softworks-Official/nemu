import { z } from 'zod'

const valueRangeSchema = z
    .object({ min: z.number(), max: z.number() })
    .refine((range) => range.min < range.max)
export type ValueRange = z.infer<typeof valueRangeSchema>

export const deviceLimitsSchema = z.object({
    brightness: valueRangeSchema.optional().catch(undefined),
    colorTemp: valueRangeSchema
        .refine((range) => range.min > 0)
        .optional()
        .catch(undefined),
    occupiedHeatingSetpoint: valueRangeSchema.optional().catch(undefined),
    occupiedCoolingSetpoint: valueRangeSchema.optional().catch(undefined),
    currentHeatingSetpoint: valueRangeSchema.optional().catch(undefined),
    systemModes: z.array(z.string()).min(1).optional().catch(undefined),
})
export type DeviceLimits = z.infer<typeof deviceLimitsSchema>

export const DEFAULT_BRIGHTNESS_RANGE: ValueRange = { min: 0, max: 254 }
export const DEFAULT_COLOR_TEMP_RANGE: ValueRange = { min: 153, max: 500 }

type Limited = { limits?: DeviceLimits }

export function brightnessRange(device: Limited): ValueRange {
    return device.limits?.brightness ?? DEFAULT_BRIGHTNESS_RANGE
}

export function colorTempRange(device: Limited): ValueRange {
    return device.limits?.colorTemp ?? DEFAULT_COLOR_TEMP_RANGE
}

export function clampToRange(value: number, range: ValueRange): number {
    return Math.min(range.max, Math.max(range.min, value))
}

export function brightnessToPercent(raw: number, range: ValueRange): number {
    const share = (clampToRange(raw, range) - range.min) / span(range)
    return Math.round(share * 100)
}

export function percentToBrightness(
    percent: number,
    range: ValueRange
): number {
    const share = clampToRange(percent, { min: 0, max: 100 }) / 100
    return Math.round(range.min + share * span(range))
}

function span(range: ValueRange): number {
    return range.max - range.min
}

export function miredsToKelvin(mireds: number): number {
    return Math.round(1_000_000 / mireds)
}

export function kelvinToMireds(kelvin: number, range: ValueRange): number {
    return clampToRange(Math.round(1_000_000 / kelvin), range)
}

export function kelvinRange(mireds: ValueRange): ValueRange {
    return { min: miredsToKelvin(mireds.max), max: miredsToKelvin(mireds.min) }
}
