'use client'

import { useControllerSession } from '@nemu/controller'
import {
    SidebarGroup,
    SidebarGroupContent,
    SidebarMenu,
    SidebarMenuButton,
    SidebarMenuItem,
} from '@nemu/ui/components/sidebar'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { navigation } from '~/lib/navigation'

export function NavMain() {
    const pathname = usePathname()
    const session = useControllerSession()
    const items = navigation.filter(
        (item) =>
            (!item.feature || session?.features.includes(item.feature)) &&
            (!item.ownersOnly || session?.role === 'owner')
    )

    return (
        <SidebarGroup>
            <SidebarGroupContent className="flex flex-col gap-2">
                <SidebarMenu>
                    {items.map((item) => (
                        <SidebarMenuItem key={item.href}>
                            <SidebarMenuButton
                                asChild
                                className="h-9 gap-2.5 px-2 text-muted-foreground data-[active=true]:text-sidebar-accent-foreground data-[active=true]:[&_svg]:text-primary"
                                isActive={isInSection(pathname, item.href)}
                            >
                                <Link href={item.href}>
                                    <item.icon className="size-4" />
                                    {item.label}
                                </Link>
                            </SidebarMenuButton>
                        </SidebarMenuItem>
                    ))}
                </SidebarMenu>
            </SidebarGroupContent>
        </SidebarGroup>
    )
}

function isInSection(pathname: string, href: string) {
    if (href === '/') return pathname === href
    return pathname === href || pathname.startsWith(`${href}/`)
}
