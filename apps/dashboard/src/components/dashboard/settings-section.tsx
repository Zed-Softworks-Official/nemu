import { type ReactNode, useId } from 'react'

export function SettingsSection({
    title,
    description,
    action,
    children,
}: {
    title: string
    description?: ReactNode
    action?: ReactNode
    children: ReactNode
}) {
    const headingId = useId()
    return (
        <section aria-labelledby={headingId} className="space-y-5">
            <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 space-y-1">
                    <h2
                        className="font-heading font-medium text-lg"
                        id={headingId}
                    >
                        {title}
                    </h2>
                    {description ? (
                        <p className="max-w-prose text-muted-foreground text-sm leading-relaxed">
                            {description}
                        </p>
                    ) : null}
                </div>
                {action}
            </div>
            {children}
        </section>
    )
}
