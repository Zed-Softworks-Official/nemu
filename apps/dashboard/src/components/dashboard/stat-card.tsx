import { Card, CardContent } from '@nemu/ui/components/card'

type StatCardProps = {
    label: string
    value: string
    detail: string
}

export function StatCard({ label, value, detail }: StatCardProps) {
    return (
        <Card size="sm">
            <CardContent>
                <p className="text-muted-foreground text-xs">{label}</p>
                <p className="mt-1 font-heading font-semibold text-2xl tabular-nums tracking-tight">
                    {value}
                </p>
                <p className="mt-1 text-muted-foreground text-xs">{detail}</p>
            </CardContent>
        </Card>
    )
}
