import { cn } from '@nemu/ui/lib/utils'
import { Check, ChevronsUpDown, House, Plus } from 'lucide-react-native'
import { useState } from 'react'
import { Pressable, View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

export function HomeSwitcher(props: { onDone: () => void }) {
    const { homes, activeHome, selectHome, switchHome } = useHomeSession()
    const [open, setOpen] = useState(false)

    if (!activeHome) return null

    function choose(action: () => void) {
        setOpen(false)
        action()
        props.onDone()
    }

    return (
        <View className="gap-1">
            <Pressable
                accessibilityLabel={`Home: ${activeHome.name}. Switch Home`}
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                className={cn(
                    'flex-row items-center gap-3 rounded-sm p-2 active:bg-muted',
                    open && 'bg-muted'
                )}
                onPress={() => setOpen((was) => !was)}
            >
                <View className="size-9 items-center justify-center rounded-sm bg-primary">
                    <House color={colors.primaryForeground} size={20} />
                </View>
                <View className="min-w-0 flex-1">
                    <Text
                        className="font-medium text-base text-foreground"
                        numberOfLines={1}
                    >
                        {activeHome.name}
                    </Text>
                    <Text className="text-muted-foreground text-xs">
                        Switch Home
                    </Text>
                </View>
                <ChevronsUpDown color={colors.mutedForeground} size={16} />
            </Pressable>
            {open ? (
                <View className="gap-1 rounded-sm border border-border bg-popover p-1">
                    {(homes ?? []).map((home) => {
                        const selected =
                            home.controllerId === activeHome.controllerId
                        return (
                            <Pressable
                                accessibilityLabel={home.name}
                                accessibilityRole="button"
                                accessibilityState={{ selected }}
                                className="min-h-12 flex-row items-center gap-2 rounded-sm px-2 active:bg-muted"
                                key={home.controllerId}
                                onPress={() =>
                                    choose(() => selectHome(home.controllerId))
                                }
                            >
                                <Text
                                    className="min-w-0 flex-1 text-foreground text-sm"
                                    numberOfLines={1}
                                >
                                    {home.name}
                                </Text>
                                {selected ? (
                                    <Check color={colors.primary} size={16} />
                                ) : null}
                            </Pressable>
                        )
                    })}
                    <View className="my-1 h-px bg-border" />
                    <Pressable
                        accessibilityLabel="Add a Home"
                        accessibilityRole="button"
                        className="min-h-12 flex-row items-center gap-2 rounded-sm px-2 active:bg-muted"
                        onPress={() => choose(switchHome)}
                    >
                        <Plus color={colors.mutedForeground} size={16} />
                        <Text className="text-muted-foreground text-sm">
                            Add a Home
                        </Text>
                    </Pressable>
                </View>
            ) : null}
        </View>
    )
}
