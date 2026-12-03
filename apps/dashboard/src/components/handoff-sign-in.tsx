'use client'

import { RedirectToSignIn, Show } from '@clerk/nextjs'
import { useEffect } from 'react'

import { keepHandoffThroughSignIn } from '~/lib/channel-handoff'

function KeepHandoff() {
    useEffect(keepHandoffThroughSignIn, [])
    return null
}

/**
 * The handoff pages' sign-in. A signed-out browser keeps the page's offer
 * or grant first, since coming back from sign-in drops the fragment.
 */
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
