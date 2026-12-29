import { Card } from '@nemu/ui/components/card'

type Stat = {
    label: string
    value: string
    detail: string
}

export function StatStrip({ stats }: { stats: Stat[] }) {
    return (
        <Card className="grid gap-0 divide-y py-0 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {stats.map(({ label, value, detail }) => (
                <div className="px-6 py-5" key={label}>
                    <p className="text-muted-foreground text-xs">{label}</p>
                    <p className="mt-2 font-heading font-medium text-2xl tabular-nums tracking-tight">
                        {value}
                    </p>
                    <p className="mt-1 text-muted-foreground text-xs">
                        {detail}
                    </p>
                </div>
            ))}
        </Card>
    )
}
