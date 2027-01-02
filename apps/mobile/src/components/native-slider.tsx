import { useRef } from 'react'

import { colors } from '~/constants/colors'

export type NativeSliderProps = {
    label: string
    valueText: string
    value: number
    min: number
    max: number
    disabled: boolean
    clearTrack: boolean
    onValueChange: (value: number) => void
    onRelease: (value: number) => void
}

export function NativeSlider({
    label,
    valueText,
    value,
    min,
    max,
    disabled,
    clearTrack,
    onValueChange,
    onRelease,
}: NativeSliderProps) {
    const latest = useRef<number | null>(null)

    function release() {
        const released = latest.current
        latest.current = null
        if (released !== null && !disabled) onRelease(released)
    }

    return (
        <input
            aria-label={label}
            aria-valuetext={valueText}
            disabled={disabled}
            max={max}
            min={min}
            onBlur={release}
            onChange={(event) => {
                if (disabled) return
                latest.current = Number(event.currentTarget.value)
                onValueChange(latest.current)
            }}
            onKeyUp={release}
            onPointerUp={release}
            step="any"
            style={{
                width: '100%',
                height: 44,
                accentColor: colors.primary,
                margin: 0,
                ...(clearTrack
                    ? { appearance: 'none', background: 'transparent' }
                    : null),
            }}
            type="range"
            value={value}
        />
    )
}
