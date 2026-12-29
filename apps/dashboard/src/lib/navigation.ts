import type { ControllerFeature } from '@nemu/protocol'
import {
    ArchiveIcon,
    DoorOpenIcon,
    HomeIcon,
    LampIcon,
    type LucideIcon,
    ServerIcon,
    SettingsIcon,
    WorkflowIcon,
    ZapIcon,
} from 'lucide-react'

type NavigationItem = {
    label: string
    icon: LucideIcon
    href: string
    feature?: ControllerFeature
    ownersOnly?: true
}

type NavigationGroup = {
    label?: string
    items: NavigationItem[]
}

export const navigation: NavigationGroup[] = [
    {
        items: [
            {
                label: 'Home',
                icon: HomeIcon,
                href: '/',
            },
            {
                label: 'Devices',
                icon: LampIcon,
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
        ],
    },
    {
        label: 'Controller',
        items: [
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
            {
                label: 'Settings',
                icon: SettingsIcon,
                href: '/settings',
            },
        ],
    },
]
