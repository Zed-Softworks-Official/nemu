'use client'

import { useAuth } from '@clerk/nextjs'
import {
    ConvexProviderWithClerk,
    type ConvexReactClient,
    useConvex,
    useConvexAuth,
} from '@nemu/cloud'
import type { CloudBackupConvex } from '@nemu/controller'
import { createContext, type ReactNode, useContext } from 'react'

/** The Cloud backup client, null until it is signed in. */
type Provided = { client: CloudBackupConvex | null }

const CloudBackupConvexContext = createContext<Provided | null>(null)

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
    if (props.client === props.main) {
        return (
            <CloudBackupConvexContext.Provider value={{ client: props.client }}>
                {props.children}
            </CloudBackupConvexContext.Provider>
        )
    }
    // Signs the Cloud backup client in; the main provider inside it still
    // gives every other hook the main client.
    return (
        <ConvexProviderWithClerk client={props.client} useAuth={useAuth}>
            <SignedInCloudBackupConvex client={props.client}>
                {props.children}
            </SignedInCloudBackupConvex>
        </ConvexProviderWithClerk>
    )
}

/**
 * Withholds the Cloud backup client until Convex confirms its sign-in.
 * Its provider signs it in from an effect that runs after its children's,
 * so a query sent on mount would reach Convex without an identity.
 */
function SignedInCloudBackupConvex(props: {
    client: ConvexReactClient
    children: ReactNode
}) {
    const { isAuthenticated } = useConvexAuth()
    const client = isAuthenticated ? props.client : null
    return (
        <CloudBackupConvexContext.Provider value={{ client }}>
            {props.children}
        </CloudBackupConvexContext.Provider>
    )
}

/**
 * The Convex client that lists, downloads, deletes and restores Cloud
 * backups, or null while it signs in. Outside a
 * `CloudBackupConvexProvider`, this dashboard's own.
 */
export function useCloudBackupConvex(): CloudBackupConvex | null {
    const own = useConvex()
    const provided = useContext(CloudBackupConvexContext)
    return provided ? provided.client : own
}
