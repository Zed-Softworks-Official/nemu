import { cn } from '@nemu/ui/lib/utils'
import {
    LoaderCircleIcon,
    type LucideIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import type * as React from 'react'

type NoticeTone = 'neutral' | 'warning' | 'destructive'

const TONE: Record<NoticeTone, { surface: string; icon: string }> = {
    neutral: { surface: 'bg-muted/30', icon: 'text-muted-foreground' },
    warning: {
        surface: 'border-warning/20 bg-warning/5',
        icon: 'text-warning',
    },
    destructive: {
        surface: 'border-destructive/20 bg-destructive/5',
        icon: 'text-destructive',
    },
}

function Notice({
    tone = 'neutral',
    icon = TriangleAlertIcon,
    busy = false,
    title,
    description,
    action,
    children,
    className,
    ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
    tone?: NoticeTone
    icon?: LucideIcon
    busy?: boolean
    title?: React.ReactNode
    description?: React.ReactNode
    action?: React.ReactNode
}) {
    const Icon = busy ? LoaderCircleIcon : icon
    return (
        <div
            className={cn(
                'flex flex-col gap-3 rounded-sm border p-4 sm:flex-row sm:items-center',
                TONE[tone].surface,
                className
            )}
            data-slot="notice"
            role={tone === 'destructive' ? 'alert' : 'status'}
            {...props}
        >
            <div className="flex min-w-0 flex-1 gap-3">
                <Icon
                    aria-hidden
                    className={cn(
                        'size-5 shrink-0',
                        busy && 'animate-spin',
                        TONE[tone].icon
                    )}
                />
                <div className="min-w-0 flex-1">
                    {title ? (
                        <p className="font-medium text-sm">{title}</p>
                    ) : null}
                    {description ? (
                        <div className="text-muted-foreground text-sm leading-relaxed">
                            {description}
                        </div>
                    ) : null}
                    {children}
                </div>
            </div>
            {action ? (
                <div className="flex shrink-0 flex-wrap gap-2">{action}</div>
            ) : null}
        </div>
    )
}

export { Notice }
