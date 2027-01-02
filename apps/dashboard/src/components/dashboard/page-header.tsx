import { ArrowLeftIcon } from 'lucide-react'
import Link from 'next/link'
import type { ReactNode } from 'react'

type BackLinkProps = {
    href: string
    label: string
    onNavigate?: () => void
}

type PageHeaderProps = {
    title: string
    description?: ReactNode
    back?: BackLinkProps
    actions?: ReactNode
}

export function BackLink({ href, label, onNavigate }: BackLinkProps) {
    return (
        <Link
            className="inline-flex w-fit items-center gap-1.5 rounded-sm text-muted-foreground text-sm outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring"
            href={href}
            onNavigate={onNavigate}
        >
            <ArrowLeftIcon className="size-4" />
            {label}
        </Link>
    )
}

export function PageHeader({
    title,
    description,
    back,
    actions,
}: PageHeaderProps) {
    return (
        <div className="flex flex-col gap-3">
            {back ? <BackLink {...back} /> : null}
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0 max-w-2xl space-y-1 sm:min-w-60">
                    <h1 className="break-words font-heading font-medium text-[1.75rem] leading-9 tracking-tight">
                        {title}
                    </h1>
                    {description ? (
                        <div className="text-muted-foreground text-sm leading-relaxed">
                            {description}
                        </div>
                    ) : null}
                </div>
                {actions ? (
                    <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                        {actions}
                    </div>
                ) : null}
            </div>
        </div>
    )
}
