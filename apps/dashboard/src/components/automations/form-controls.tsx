'use client'

import { ALL_WEEKDAYS } from '@nemu/controller/automation-draft'
import { WEEKDAYS } from '@nemu/controller/automation-text'
import type { Weekday } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Input } from '@nemu/ui/components/input'
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@nemu/ui/components/select'
import { cn } from '@nemu/ui/lib/utils'
import { type ComponentProps, type ReactNode, useId } from 'react'
import { useCloseWithPaneKey } from '~/components/dashboard/settings-pane'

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

export function SelectField({
    label,
    value,
    onChange,
    options,
    placeholder,
    disabled,
}: {
    label: string
    value: string
    onChange: (value: string) => void
    options: { value: string; label: string; disabled?: boolean }[]
    placeholder?: string
    disabled?: boolean
}) {
    const closeWithPane = useCloseWithPaneKey()
    return (
        <LabeledField label={label}>
            {(id) => (
                <Select
                    disabled={disabled}
                    key={closeWithPane}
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
                </Select>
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
                            'flex h-9 min-w-12 cursor-pointer items-center justify-center rounded-sm border px-3 text-muted-foreground text-sm transition-colors hover:text-foreground has-focus-visible:ring-3 has-focus-visible:ring-ring',
                            checked &&
                                'border-primary/40 bg-primary/15 text-foreground'
                        )}
                        htmlFor={`${id}-${day}`}
                        key={day}
                    >
                        <input
                            checked={checked}
                            className="sr-only"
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
        <fieldset className="relative rounded-sm bg-muted/40 p-4">
            <legend className="float-left mb-3 w-full font-medium text-sm">
                {legend}
            </legend>
            {onRemove ? (
                <Button
                    aria-label={removeLabel}
                    className="absolute top-2.5 right-2.5"
                    onClick={onRemove}
                    size="sm"
                    type="button"
                    variant="ghost"
                >
                    Remove
                </Button>
            ) : null}
            <div className="clear-both space-y-3">{children}</div>
        </fieldset>
    )
}
