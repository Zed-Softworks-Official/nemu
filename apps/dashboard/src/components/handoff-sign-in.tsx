'use client'

import { RedirectToSignIn, Show } from '@clerk/nextjs'
import { useEffect } from 'react'

import { keepHandoffThroughSignIn } from '~/lib/channel-handoff'

function KeepHandoff() {
    useEffect(keepHandoffThroughSignIn, [])
    return null
}

export function HandoffSignIn({ children }: { children: React.ReactNode }) {
    return (
        <>
            <Show when="signed-in">{children}</Show>
            <Show when="signed-out">
                <KeepHandoff />
                <RedirectToSignIn />
            </Show>
        </>
    )
}
