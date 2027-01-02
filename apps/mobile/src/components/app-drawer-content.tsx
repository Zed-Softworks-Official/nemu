import nemuLogo from '@nemu/assets/logos/logo-dark.png'
import { cn } from '@nemu/ui/lib/utils'
import { Image } from 'expo-image'
import { router, useSegments } from 'expo-router'
import type { DrawerContentComponentProps } from 'expo-router/drawer'
import { DrawerContentScrollView } from 'expo-router/drawer'
import {
    Cloud,
    DoorOpen,
    Home,
    Server,
    Settings,
    User,
    Workflow,
    X,
} from 'lucide-react-native'
import type { ComponentType } from 'react'
import { Pressable, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { HomeSwitcher } from '~/components/home-switcher'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { activeTab, type Tab } from '~/lib/tab-routes'
import { useAutomationsSupported } from '~/lib/use-automations-supported'

type DrawerLink = {
    name: 'home' | StackScreen
    label: string
    description: string
    icon: ComponentType<{ color: string; size: number }>
}

type StackScreen =
    | 'rooms'
    | 'automations'
    | 'system'
    | 'plan'
    | 'settings'
    | 'account'

function openLink(name: DrawerLink['name'], tab: Tab) {
    if (name === 'home') {
        router.navigate('/')
        return
    }
    router.navigate(`/(app)/(tabs)/${tab}/${name}`)
}

const links: DrawerLink[] = [
    {
        name: 'home',
        label: 'Home',
        description: 'Overview and status',
        icon: Home,
    },
    {
        name: 'rooms',
        label: 'Rooms',
        description: 'Devices by Room',
        icon: DoorOpen,
    },
    {
        name: 'automations',
        label: 'Automations',
        description: 'Schedules and triggers',
        icon: Workflow,
    },
    {
        name: 'system',
        label: 'System',
        description: 'Controller health',
        icon: Server,
    },
    {
        name: 'plan',
        label: 'Plan',
        description: 'Coverage and storage',
        icon: Cloud,
    },
    {
        name: 'settings',
        label: 'Settings',
        description: 'Home preferences',
        icon: Settings,
    },
    {
        name: 'account',
        label: 'Account',
        description: 'Profile and security',
        icon: User,
    },
]

export function AppDrawerContent(props: DrawerContentComponentProps) {
    const insets = useSafeAreaInsets()
    const segments = useSegments() as string[]
    const leaf = segments.at(-1)
    const focused = links.some((link) => link.name === leaf) ? leaf : 'home'
    const automations = useAutomationsSupported() === true
    const shown = links.filter(
        (link) => link.name !== 'automations' || automations
    )
    const closeDrawer = () =>
        props.navigation.dispatch({ type: 'CLOSE_DRAWER' })

    return (
        <View className="flex-1 border-border border-l bg-background">
            <DrawerContentScrollView
                {...props}
                contentContainerStyle={{
                    paddingTop: insets.top + 8,
                    paddingBottom: insets.bottom + 16,
                    flexGrow: 1,
                }}
                style={{ backgroundColor: 'transparent' }}
            >
                <View className="gap-4 border-border border-b px-5 pb-5">
                    <View className="flex-row items-start justify-between gap-3">
                        <View className="min-w-0 flex-1 gap-1">
                            <Image
                                accessibilityLabel="Nemu"
                                contentFit="contain"
                                source={nemuLogo}
                                style={{ width: 102, height: 40 }}
                            />
                            <Text className="text-muted-foreground text-sm">
                                More views and settings
                            </Text>
                        </View>
                        <Pressable
                            accessibilityLabel="Close menu"
                            accessibilityRole="button"
                            className="-mt-1 -mr-3 size-12 items-center justify-center rounded-sm active:bg-muted"
                            onPress={closeDrawer}
                        >
                            <X color={colors.foreground} size={20} />
                        </Pressable>
                    </View>
                    <HomeSwitcher onDone={closeDrawer} />
                </View>

                <View className="gap-1 p-3">
                    {shown.map((link) => {
                        const active = focused === link.name
                        const Icon = link.icon

                        return (
                            <Pressable
                                accessibilityRole="button"
                                accessibilityState={{ selected: active }}
                                className={cn(
                                    'flex-row items-center gap-3 rounded-sm px-3 py-3 active:bg-muted',
                                    active && 'bg-secondary'
                                )}
                                key={link.name}
                                onPress={() => {
                                    openLink(link.name, activeTab(segments))
                                    closeDrawer()
                                }}
                            >
                                <View
                                    className={cn(
                                        'size-10 items-center justify-center rounded-sm bg-muted',
                                        active && 'bg-accent'
                                    )}
                                >
                                    <Icon
                                        color={
                                            active
                                                ? colors.primary
                                                : colors.mutedForeground
                                        }
                                        size={20}
                                    />
                                </View>
                                <View className="min-w-0 flex-1 gap-1">
                                    <Text className="font-medium text-base text-foreground">
                                        {link.label}
                                    </Text>
                                    <Text className="text-muted-foreground text-xs">
                                        {link.description}
                                    </Text>
                                </View>
                            </Pressable>
                        )
                    })}
                </View>
            </DrawerContentScrollView>
        </View>
    )
}
