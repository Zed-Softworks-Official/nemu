import { type ColorControl, normalizeHex } from '@nemu/controller'
import { useEffect, useEffectEvent, useRef, useState } from 'react'

export function DeviceColorInput({
    control,
    current,
    disabled,
    name,
    onPick,
}: {
    control: ColorControl
    current: boolean
    disabled: boolean
    name: string
    onPick: (hex: string) => void
}) {
    const input = useRef<HTMLInputElement>(null)
    const [draft, setDraft] = useState<string | null>(null)
    const shown = draft ?? control.hex
    const pick = useEffectEvent((next: string) => {
        setDraft(null)
        const hex = normalizeHex(next)
        if (hex && hex !== control.hex) onPick(hex)
    })

    useEffect(() => {
        const element = input.current
        if (!element) return
        const closed = () => pick(element.value)
        element.addEventListener('change', closed)
        return () => element.removeEventListener('change', closed)
    }, [])

    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between text-sm">
                <span className="font-medium">{control.label}</span>
                <span
                    className={
                        current
                            ? 'tabular-nums'
                            : 'text-muted-foreground tabular-nums'
                    }
                >
                    {shown ?? 'Unknown'}
                </span>
            </div>
            <input
                aria-label={`${name} color`}
                className="h-10 w-full cursor-pointer rounded-sm border bg-transparent p-1 outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                disabled={disabled}
                onChange={(event) => setDraft(event.target.value.toUpperCase())}
                ref={input}
                type="color"
                value={shown ?? '#FFFFFF'}
            />
        </div>
    )
}
