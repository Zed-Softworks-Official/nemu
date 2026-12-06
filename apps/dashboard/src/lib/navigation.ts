import type { ControllerFeature } from '@nemu/protocol'
import {
    ArchiveIcon,
    ComputerIcon,
    DoorOpenIcon,
    HomeIcon,
    type LucideIcon,
    ServerIcon,
    WorkflowIcon,
    ZapIcon,
} from 'lucide-react'

type NavigationItem = {
    label: string
    icon: LucideIcon
    href: string
    /** Shown only when the connected Controller announces this feature. */
    feature?: ControllerFeature
    /** Shown only to the Home's Owners. */
    ownersOnly?: true
}

export const navigation: NavigationItem[] = [
    {
        label: 'Home',
        icon: HomeIcon,
        href: '/',
    },
    {
        label: 'Devices',
        icon: ComputerIcon,
        href: '/devices',
    },
    {
        label: 'Rooms',
        icon: DoorOpenIcon,
        href: '/rooms',
    },
    {
        label: 'Automations',
        icon: WorkflowIcon,
        href: '/automations',
        feature: 'automations',
    },
    {
        label: 'Energy',
        icon: ZapIcon,
        href: '/energy',
    },
    {
        label: 'Backups',
        icon: ArchiveIcon,
        href: '/backups',
        ownersOnly: true,
    },
    {
        label: 'System',
        icon: ServerIcon,
        href: '/system',
    },
]
