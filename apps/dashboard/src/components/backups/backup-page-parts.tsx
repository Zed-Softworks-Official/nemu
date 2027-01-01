import type { ReactNode } from 'react'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'

export function BackupsPageFrame(props: { children: ReactNode }) {
    return (
        <Page>
            <PageHeader
                description="Back up the whole Home, keep Cloud backups, and restore one."
                title="Backups"
            />
            {props.children}
        </Page>
    )
}
