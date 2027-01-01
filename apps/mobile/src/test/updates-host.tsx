import { createMemoryAttentionDismissalStore } from '@nemu/controller'
import { UpdatesProvider } from '@nemu/controller/updates'
import { type ReactNode, useState } from 'react'

import { InstallAcceptedProvider } from '~/components/install-accepted'

export function UpdatesHost({ children }: { children: ReactNode }) {
    const [dismissals] = useState(createMemoryAttentionDismissalStore)
    return (
        <UpdatesProvider dismissals={dismissals}>
            <InstallAcceptedProvider>{children}</InstallAcceptedProvider>
        </UpdatesProvider>
    )
}
