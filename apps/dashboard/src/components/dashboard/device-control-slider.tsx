'use client'

import type { LevelControl } from '@nemu/controller'
import { Slider } from '@nemu/ui/components/slider'
import { cn } from '@nemu/ui/lib/utils'
import { useRef, useState } from 'react'

const WARM_TO_COOL =
    '[&_[data-slot=slider-range]]:bg-transparent [&_[data-slot=slider-track]]:bg-[linear-gradient(90deg,#ff9329,#fff1e0,#bcd4ff)]'
const COLOR_TEMP_STEP_KELVIN = 50

export function DeviceControlSlider({
    control,
    current,
    disabled,
    onRelease,
}: {
    control: LevelControl
    current: boolean
    disabled: boolean
    onRelease: (value: number) => void
}) {
    const { value, min, max, label, format, snap } = control
    const warmToCool = control.track === 'warmToCool'
    const [dragged, setDragged] = useState<number | null>(null)
    const keyHeld = useRef(false)
    const shown = disabled || dragged === null ? value : snap(dragged)

    function release(next: number) {
        setDragged(null)
        if (snap(next) !== value) onRelease(snap(next))
    }

    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between text-sm">
                <span className="font-medium">{label}</span>
                <span
                    className={cn(
                        'tabular-nums',
                        !current && 'text-muted-foreground'
                    )}
                >
                    {format(shown)}
                </span>
            </div>
            <Slider
                aria-label={label}
                aria-valuetext={format(shown)}
                className={warmToCool ? WARM_TO_COOL : undefined}
                disabled={disabled}
                max={max}
                min={min}
                onBlur={() => {
                    keyHeld.current = false
                    setDragged(null)
                }}
                onKeyDown={() => {
                    keyHeld.current = true
                }}
                onKeyUp={() => {
                    keyHeld.current = false
                    if (dragged !== null && !disabled) release(dragged)
                }}
                onPointerUp={() => setDragged(null)}
                onValueChange={([next]) => {
                    if (next !== undefined) setDragged(next)
                }}
                onValueCommit={([next]) => {
                    if (!keyHeld.current && next !== undefined) release(next)
                }}
                step={warmToCool ? COLOR_TEMP_STEP_KELVIN : 1}
                value={[
                    disabled || dragged === null
                        ? Math.min(max, Math.max(min, value))
                        : dragged,
                ]}
            />
        </div>
    )
}
