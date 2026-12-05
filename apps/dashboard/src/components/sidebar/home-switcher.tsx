'use client'

import { api, useConvexAuth, useQuery } from '@nemu/cloud'
import { getRememberedControllerId } from '@nemu/controller'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@nemu/ui/components/dropdown-menu'
import {
    SidebarMenu,
    SidebarMenuButton,
    SidebarMenuItem,
    useSidebar,
} from '@nemu/ui/components/sidebar'
import { ArrowUpRight, Check, ChevronsUpDown, House } from 'lucide-react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'

import {
    otherDashboardHost,
    otherDashboardStayUrl,
    sectionPath,
    switchHomePath,
} from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

/**
 * The active Home, and a menu of the Account's Homes that opens each at the
 * section the user is in. The Canary dashboard lists its Canary Homes; both
 * end with the other channel's dashboard.
 */
export function HomeSwitcher() {
    const { isAuthenticated } = useConvexAuth()
    const { isMobile } = useSidebar()
    const section = sectionPath(usePathname())
    const homes = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const current = getRememberedControllerId()
    const active = homes?.find((home) => home.controllerId === current)
    const canary = DASHBOARD_CHANNEL === 'canary'

    return (
        <SidebarMenu>
            <SidebarMenuItem>
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <SidebarMenuButton
                            className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
                            size="lg"
                        >
                            <div className="flex aspect-square size-8 items-center justify-center rounded-sm bg-sidebar-primary text-sidebar-primary-foreground">
                                <House className="size-4" />
                            </div>
                            <div className="grid flex-1 text-left text-sm leading-tight">
                                <span className="truncate font-medium">
                                    {active?.name ?? 'Choose a Home'}
                                </span>
                                <span className="truncate text-muted-foreground text-xs">
                                    {canary ? 'Canary' : 'Stable'}
                                </span>
                            </div>
                            <ChevronsUpDown className="ml-auto size-4" />
                        </SidebarMenuButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                        align="start"
                        className="w-(--radix-dropdown-menu-trigger-width) min-w-56 rounded-sm"
                        side={isMobile ? 'bottom' : 'right'}
                        sideOffset={4}
                    >
                        <DropdownMenuLabel className="text-muted-foreground text-xs">
                            {canary ? 'Canary Homes' : 'Homes'}
                        </DropdownMenuLabel>
                        {homes?.map((home) => {
                            const selected = home.controllerId === current
                            return (
                                <DropdownMenuItem
                                    asChild
                                    key={home.controllerId}
                                >
                                    <Link
                                        aria-current={selected || undefined}
                                        href={switchHomePath(
                                            home.controllerId,
                                            section
                                        )}
                                    >
                                        <span className="truncate">
                                            {home.name}
                                        </span>
                                        {selected && (
                                            <Check className="ml-auto" />
                                        )}
                                    </Link>
                                </DropdownMenuItem>
                            )
                        })}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem asChild>
                            <a href={otherDashboardStayUrl()}>
                                <span className="truncate">
                                    {canary ? 'Stable' : 'Canary'} Homes on{' '}
                                    {otherDashboardHost()}
                                </span>
                                <ArrowUpRight className="ml-auto" />
                            </a>
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </SidebarMenuItem>
        </SidebarMenu>
    )
}
