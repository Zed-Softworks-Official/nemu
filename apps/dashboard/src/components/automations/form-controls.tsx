'use client'

import { ALL_WEEKDAYS } from '@nemu/controller/automation-draft'
import { WEEKDAYS } from '@nemu/controller/automation-text'
import type { Weekday } from '@nemu/protocol'
import { Input } from '@nemu/ui/components/input'
import {
    SelectContent,
    SelectItem,
    Select as SelectRoot,
    SelectTrigger,
    SelectValue,
} from '@nemu/ui/components/select'
import { cn } from '@nemu/ui/lib/utils'
import { type ComponentProps, type ReactNode, useId } from 'react'

/** A labelled control in the editor's grid. */
export function LabeledField({
    label,
    children,
    hint,
}: {
    label: string
    hint?: string
    children: (id: string) => ReactNode
}) {
    const id = useId()
    return (
        <div className="flex min-w-0 flex-col gap-1.5">
            <label className="text-muted-foreground text-xs" htmlFor={id}>
                {label}
            </label>
            {children(id)}
            {hint ? (
                <p className="text-muted-foreground text-xs">{hint}</p>
            ) : null}
        </div>
    )
}

export function Select({
    label,
    value,
    onChange,
    options,
    placeholder,
}: {
    label: string
    value: string
    onChange: (value: string) => void
    options: { value: string; label: string; disabled?: boolean }[]
    placeholder?: string
}) {
    return (
        <LabeledField label={label}>
            {(id) => (
                <SelectRoot
                    // Inside a form, Radix mirrors the value into a hidden
                    // select. When the value and options change together, that
                    // select reports '' before its new options arrive. No
                    // option is '', so that report is never a choice.
                    onValueChange={(next) => {
                        if (next !== '') onChange(next)
                    }}
                    value={value}
                >
                    <SelectTrigger className="w-full" id={id}>
                        <SelectValue placeholder={placeholder} />
                    </SelectTrigger>
                    <SelectContent position="popper">
                        {options.map((option) => (
                            <SelectItem
                                disabled={option.disabled}
                                key={option.value}
                                value={option.value}
                            >
                                {option.label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </SelectRoot>
            )}
        </LabeledField>
    )
}

export function TextInput({
    label,
    hint,
    onChange,
    ...props
}: Omit<ComponentProps<typeof Input>, 'onChange' | 'id'> & {
    label: string
    hint?: string
    onChange: (value: string) => void
}) {
    return (
        <LabeledField hint={hint} label={label}>
            {(id) => (
                <Input
                    id={id}
                    onChange={(event) => onChange(event.target.value)}
                    {...props}
                />
            )}
        </LabeledField>
    )
}

export function WeekdayPicker({
    value,
    onChange,
}: {
    value: Weekday[]
    onChange: (days: Weekday[]) => void
}) {
    const id = useId()
    return (
        <div className="flex flex-wrap gap-1.5">
            {WEEKDAYS.map(({ value: day, label }) => {
                const checked = value.includes(day)
                return (
                    <label
                        className={cn(
                            'flex cursor-pointer items-center gap-1.5 rounded-sm border px-2.5 py-1.5 text-sm',
                            checked && 'border-primary bg-primary/10'
                        )}
                        htmlFor={`${id}-${day}`}
                        key={day}
                    >
                        <input
                            checked={checked}
                            className="accent-primary"
                            id={`${id}-${day}`}
                            onChange={() =>
                                onChange(
                                    checked
                                        ? value.filter((other) => other !== day)
                                        : ALL_WEEKDAYS.filter(
                                              (other) =>
                                                  other === day ||
                                                  value.includes(other)
                                          )
                                )
                            }
                            type="checkbox"
                        />
                        {label}
                    </label>
                )
            })}
        </div>
    )
}

/** A bordered group with a legend, read by assistive tech as one part. */
export function PartFieldset({
    legend,
    onRemove,
    removeLabel,
    children,
}: {
    legend: string
    onRemove?: () => void
    removeLabel: string
    children: ReactNode
}) {
    return (
        <fieldset className="relative space-y-3 rounded-sm border p-3 pt-1">
            <legend className="px-1 font-medium text-sm">{legend}</legend>
            {onRemove ? (
                <button
                    className="absolute top-1 right-3 text-muted-foreground text-xs hover:text-destructive"
                    onClick={onRemove}
                    type="button"
                >
                    {removeLabel}
                </button>
            ) : null}
            {children}
        </fieldset>
    )
}
