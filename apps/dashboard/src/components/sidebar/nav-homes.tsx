'use client'

import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import { getRememberedControllerId } from '@nemu/controller'
import {
    SidebarGroup,
    SidebarGroupContent,
    SidebarGroupLabel,
    SidebarMenu,
    SidebarMenuButton,
    SidebarMenuItem,
} from '@nemu/ui/components/sidebar'
import Link from 'next/link'

import { OtherHomesLink } from '~/components/canary-homes'
import { ownHandoffPath } from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

/** On the Canary dashboard: its Canary Homes, and where the rest are. */
export function NavHomes() {
    if (DASHBOARD_CHANNEL !== 'canary') return null
    return <CanaryHomesGroup />
}

function CanaryHomesGroup() {
    const { isAuthenticated } = useConvexAuth()
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const current = getRememberedControllerId()

    return (
        <SidebarGroup>
            <SidebarGroupLabel>Canary Homes</SidebarGroupLabel>
            <SidebarGroupContent className="flex flex-col gap-2">
                <SidebarMenu>
                    {homes?.map((home) => (
                        <SidebarMenuItem key={home.controllerId}>
                            <SidebarMenuButton
                                asChild
                                isActive={home.controllerId === current}
                            >
                                <Link
                                    href={ownHandoffPath(
                                        home.controllerId,
                                        '/'
                                    )}
                                >
                                    {home.name}
                                </Link>
                            </SidebarMenuButton>
                        </SidebarMenuItem>
                    ))}
                </SidebarMenu>
                <OtherHomesLink className="px-2 text-muted-foreground text-xs" />
            </SidebarGroupContent>
        </SidebarGroup>
    )
}
