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

type Provided = { client: CloudBackupConvex | null }

const CloudBackupConvexContext = createContext<Provided | null>(null)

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
    return (
        <ConvexProviderWithClerk client={props.client} useAuth={useAuth}>
            <SignedInCloudBackupConvex client={props.client}>
                {props.children}
            </SignedInCloudBackupConvex>
        </ConvexProviderWithClerk>
    )
}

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

export function useCloudBackupConvex(): CloudBackupConvex | null {
    const own = useConvex()
    const provided = useContext(CloudBackupConvexContext)
    return provided ? provided.client : own
}
