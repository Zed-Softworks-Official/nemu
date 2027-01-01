import {
    type ColorControl,
    hexFromHue,
    hueFromHex,
    type LevelControl,
    MAX_HUE,
} from '@nemu/controller'
import { cn } from '@nemu/ui/lib/utils'
import { useEffect, useState } from 'react'
import { View } from 'react-native'

import { NativeSlider } from '~/components/native-slider'
import { Text } from '~/components/ui/text'

const WARM_TO_COOL = 'linear-gradient(90deg, #ff9329, #fff1e0, #bcd4ff)'
const HUES =
    'linear-gradient(90deg, #ff0000, #ffff00, #00ff00, #00ffff, #0000ff, #ff00ff, #ff0000)'

type SliderProps = {
    current: boolean
    enabled: boolean
    name: string
}

export function LevelSlider({
    control,
    onRelease,
    ...slider
}: SliderProps & {
    control: LevelControl
    onRelease: (value: number) => void
}) {
    const { format, label, max, min, snap, value } = control
    return (
        <ControlSlider
            {...slider}
            gradient={
                control.track === 'warmToCool'
                    ? { colors: WARM_TO_COOL, testID: 'warm-to-cool-track' }
                    : undefined
            }
            label={label}
            max={max}
            min={min}
            onRelease={(released) => {
                if (snap(released) !== value) onRelease(snap(released))
            }}
            textFor={(dragged) =>
                format(dragged === null ? value : snap(dragged))
            }
            value={value}
        />
    )
}

export function ColorSlider({
    control,
    onRelease,
    ...slider
}: SliderProps & {
    control: ColorControl
    onRelease: (hex: string) => void
}) {
    const { hex, label } = control
    const shown = (dragged: number | null) =>
        dragged === null ? hex : hexFromHue(Math.round(dragged))
    return (
        <ControlSlider
            {...slider}
            gradient={{ colors: HUES, testID: 'hue-track' }}
            label={label}
            max={MAX_HUE}
            min={0}
            onRelease={(released) => {
                const next = hexFromHue(Math.round(released))
                if (next !== hex) onRelease(next)
            }}
            swatchFor={shown}
            textFor={(dragged) => shown(dragged) ?? 'Unknown'}
            value={hex === undefined ? 0 : hueFromHex(hex)}
        />
    )
}

function ControlSlider({
    label,
    value,
    min,
    max,
    gradient,
    current,
    enabled,
    name,
    textFor,
    swatchFor,
    onRelease,
}: SliderProps & {
    label: string
    value: number
    min: number
    max: number
    gradient?: { colors: string; testID: string }
    textFor: (dragged: number | null) => string
    swatchFor?: (dragged: number | null) => string | undefined
    onRelease: (value: number) => void
}) {
    const [dragging, setDragging] = useState<number | null>(null)

    useEffect(() => {
        if (!enabled) setDragging(null)
    }, [enabled])

    const dragged = enabled ? dragging : null
    const swatch = swatchFor?.(dragged)

    return (
        <View className="gap-1">
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 text-foreground text-sm">
                    {label}
                </Text>
                {swatch ? (
                    <View
                        className="size-4 rounded-full border border-border"
                        style={{ backgroundColor: swatch }}
                    />
                ) : null}
                <Text
                    className={cn(
                        'text-sm tabular-nums',
                        !current && 'text-muted-foreground'
                    )}
                >
                    {textFor(dragged)}
                </Text>
            </View>
            <View className="justify-center">
                {gradient ? (
                    <View
                        className="absolute inset-x-0 h-1.5 rounded-full"
                        style={{
                            experimental_backgroundImage: gradient.colors,
                            opacity: enabled ? 1 : 0.5,
                        }}
                        testID={gradient.testID}
                    />
                ) : null}
                <NativeSlider
                    clearTrack={gradient !== undefined}
                    disabled={!enabled}
                    label={name}
                    max={max}
                    min={min}
                    onRelease={(released) => {
                        setDragging(null)
                        onRelease(released)
                    }}
                    onValueChange={setDragging}
                    value={Math.min(max, Math.max(min, dragged ?? value))}
                    valueText={textFor(dragged)}
                />
            </View>
        </View>
    )
}
