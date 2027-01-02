import { homeName, type PlanOverview } from '@nemu/controller/plans'
import { useId } from 'react'

type Homes = PlanOverview['homes']

export function HomePicker({
    legend,
    homes,
    limit,
    picked,
    disabled,
    onPick,
}: {
    legend: string
    homes: Homes
    limit: number
    picked: string[]
    disabled: boolean
    onPick: (controllerIds: string[]) => void
}) {
    const name = useId()
    const single = limit === 1
    const full = picked.length >= limit
    return (
        <fieldset disabled={disabled}>
            <legend className="sr-only">{legend}</legend>
            <div className="divide-y rounded-sm border">
                {homes.map((home) => {
                    const checked = picked.includes(home.controllerId)
                    return (
                        <label
                            className="flex min-h-11 cursor-pointer items-center gap-3 px-3 has-disabled:cursor-default has-disabled:text-muted-foreground has-focus-visible:ring-3 has-focus-visible:ring-ring"
                            key={home.controllerId}
                        >
                            <input
                                checked={checked}
                                className="size-4 shrink-0 accent-primary outline-none"
                                disabled={!single && full && !checked}
                                name={name}
                                onChange={() =>
                                    onPick(
                                        single
                                            ? [home.controllerId]
                                            : checked
                                              ? picked.filter(
                                                    (id) =>
                                                        id !== home.controllerId
                                                )
                                              : [...picked, home.controllerId]
                                    )
                                }
                                type={single ? 'radio' : 'checkbox'}
                            />
                            <span className="min-w-0 break-words">
                                {homeName(home)}
                            </span>
                        </label>
                    )
                })}
            </div>
        </fieldset>
    )
}
