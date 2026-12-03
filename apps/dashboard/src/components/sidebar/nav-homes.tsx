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
import { usePathname } from 'next/navigation'

import { OtherHomesLink } from '~/components/canary-homes'
import { ownHandoffPath, sectionPath } from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

/**
 * The Account's Homes, each opened at the section the user is in. The
 * Canary dashboard lists its Canary Homes and says where the rest are.
 */
export function NavHomes() {
    const { isAuthenticated } = useConvexAuth()
    const section = sectionPath(usePathname())
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const current = getRememberedControllerId()

    return (
        <SidebarGroup>
            <SidebarGroupLabel>
                {DASHBOARD_CHANNEL === 'canary' ? 'Canary Homes' : 'Homes'}
            </SidebarGroupLabel>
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
                                        section
                                    )}
                                >
                                    {home.name}
                                </Link>
                            </SidebarMenuButton>
                        </SidebarMenuItem>
                    ))}
                </SidebarMenu>
                {DASHBOARD_CHANNEL === 'canary' && (
                    <OtherHomesLink className="px-2 text-muted-foreground text-xs" />
                )}
            </SidebarGroupContent>
        </SidebarGroup>
    )
}
