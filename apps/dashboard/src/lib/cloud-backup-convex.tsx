'use client'

import { useAuth } from '@clerk/nextjs'
import {
    ConvexProviderWithClerk,
    type ConvexReactClient,
    useConvex,
} from '@nemu/cloud'
import type { CloudBackupConvex } from '@nemu/controller'
import { createContext, type ReactNode, useContext } from 'react'

const CloudBackupConvexContext = createContext<CloudBackupConvex | null>(null)

/**
 * Gives `useCloudBackupConvex` the Convex client Cloud backups live in.
 * A client other than `main` is signed in with the same Clerk session;
 * `main` stays the client every other `useConvex` sees.
 */
export function CloudBackupConvexProvider(props: {
    client: ConvexReactClient
    main: ConvexReactClient
    children: ReactNode
}) {
    const provided = (
        <CloudBackupConvexContext.Provider value={props.client}>
            {props.children}
        </CloudBackupConvexContext.Provider>
    )
    if (props.client === props.main) return provided
    // Signs the Cloud backup client in; the main provider inside it still
    // gives every other hook the main client.
    return (
        <ConvexProviderWithClerk client={props.client} useAuth={useAuth}>
            {provided}
        </ConvexProviderWithClerk>
    )
}

/**
 * The Convex client that lists, downloads, deletes and restores Cloud
 * backups: outside a `CloudBackupConvexProvider`, this dashboard's own.
 */
export function useCloudBackupConvex(): CloudBackupConvex {
    const own = useConvex()
    return useContext(CloudBackupConvexContext) ?? own
}
