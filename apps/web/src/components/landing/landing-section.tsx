import { cn } from '@nemu/ui/lib/utils'
import type { ReactNode } from 'react'

type LandingSectionProps = {
    children: ReactNode
    className?: string
    id?: string
}

export function LandingSection({
    children,
    className,
    id,
}: LandingSectionProps) {
    return (
        <section
            className={cn('relative scroll-mt-20 bg-background', className)}
            id={id}
        >
            <div className="relative mx-auto max-w-6xl px-5 py-24 sm:px-8 lg:py-28">
                {children}
            </div>
        </section>
    )
}
