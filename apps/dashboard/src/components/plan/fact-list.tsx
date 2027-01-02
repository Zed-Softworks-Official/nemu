import type { PlanFact } from '@nemu/controller/plans'

export function FactList({ facts }: { facts: PlanFact[] }) {
    return (
        <dl className="divide-y text-sm">
            {facts.map(({ label, value }) => (
                <div
                    className="flex justify-between gap-6 py-2.5 first:pt-0 last:pb-0"
                    key={label}
                >
                    <dt className="shrink-0 text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 break-words text-right tabular-nums">
                        {value}
                    </dd>
                </div>
            ))}
        </dl>
    )
}
