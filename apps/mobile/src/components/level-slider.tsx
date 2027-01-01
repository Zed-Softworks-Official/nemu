import { cn } from '@nemu/ui/lib/utils'
import { useEffect, useState } from 'react'
import { View } from 'react-native'

import { NativeSlider } from '~/components/native-slider'
import { Text } from '~/components/ui/text'
import type { DeviceControl } from '~/lib/device-control'

const WARM_TO_COOL = 'linear-gradient(90deg, #ff9329, #fff1e0, #bcd4ff)'

export function LevelSlider({
    control,
    value,
    current,
    enabled,
    name,
    onRelease,
}: {
    control: Extract<DeviceControl, { kind: 'level' }>
    value: number
    current: boolean
    enabled: boolean
    name: string
    onRelease: (value: number) => void
}) {
    const [dragged, setDragged] = useState<number | null>(null)

    useEffect(() => {
        if (!enabled) setDragged(null)
    }, [enabled])

    const shown = enabled && dragged !== null ? control.snap(dragged) : value
    const position = enabled && dragged !== null ? dragged : value
    const gradient = control.track === 'warmToCool'

    return (
        <View className="gap-1">
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 text-foreground text-sm">
                    {control.label}
                </Text>
                <Text
                    className={cn(
                        'text-sm tabular-nums',
                        !current && 'text-muted-foreground'
                    )}
                >
                    {control.format(shown)}
                </Text>
            </View>
            <View className="justify-center">
                {gradient ? (
                    <View
                        className="absolute inset-x-0 h-1.5 rounded-full"
                        style={{
                            experimental_backgroundImage: WARM_TO_COOL,
                            opacity: enabled ? 1 : 0.5,
                        }}
                        testID="warm-to-cool-track"
                    />
                ) : null}
                <NativeSlider
                    clearTrack={gradient}
                    disabled={!enabled}
                    label={name}
                    max={control.max}
                    min={control.min}
                    onRelease={(released) => {
                        setDragged(null)
                        onRelease(control.snap(released))
                    }}
                    onValueChange={setDragged}
                    value={Math.min(
                        control.max,
                        Math.max(control.min, position)
                    )}
                    valueText={control.format(shown)}
                />
            </View>
        </View>
    )
}
