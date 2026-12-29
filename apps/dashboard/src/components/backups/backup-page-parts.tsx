import type { ReactNode } from 'react'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'

export function Notice(props: { tone: 'info' | 'error'; children: ReactNode }) {
    return (
        <p
            className={
                props.tone === 'error'
                    ? 'rounded-sm border border-destructive/40 bg-destructive/10 p-3 text-sm'
                    : 'rounded-sm border border-border/80 bg-muted/30 p-3 text-sm'
            }
            role={props.tone === 'error' ? 'alert' : 'status'}
        >
            {props.children}
        </p>
    )
}

export function BackupsPageFrame(props: { children: ReactNode }) {
    return (
        <Page>
            <PageHeader
                description="Back up the whole Home, keep Cloud backups, and restore one."
                eyebrow="Home"
                title="Backups"
            />
            {props.children}
        </Page>
    )
}
