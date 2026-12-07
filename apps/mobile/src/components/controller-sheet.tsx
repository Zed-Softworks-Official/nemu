import { createContext, type ReactNode, useContext } from 'react'
import { ScrollView, View } from 'react-native'

import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'

type ControllerSheetValue = {
    reachable: boolean
}

const ControllerSheetContext = createContext<ControllerSheetValue | null>(null)

export function ControllerSheet({
    title,
    detail,
    onClose,
    children,
}: {
    title: string
    detail?: string
    onClose: () => void
    children: ReactNode
}) {
    const { live } = useHomeControl()
    return (
        <ControllerSheetContext.Provider value={{ reachable: live }}>
            <ScrollView
                contentContainerClassName="gap-6 p-6 pb-10"
                keyboardShouldPersistTaps="handled"
            >
                <View className="flex-row items-start justify-between gap-3">
                    <View className="min-w-0 flex-1 gap-1">
                        <Text
                            accessibilityRole="header"
                            className="font-semibold text-foreground text-xl"
                        >
                            {title}
                        </Text>
                        {detail ? (
                            <Text className="text-muted-foreground text-sm">
                                {detail}
                            </Text>
                        ) : null}
                    </View>
                    <Button onPress={onClose} title="Done" variant="ghost" />
                </View>
                {live ? null : <SheetUnreachableBanner />}
                {children}
            </ScrollView>
        </ControllerSheetContext.Provider>
    )
}

export function useControllerSheet(): ControllerSheetValue {
    const sheet = useContext(ControllerSheetContext)
    const { live } = useHomeControl()
    return sheet ?? { reachable: live }
}

export function SheetSection({
    title,
    children,
}: {
    title: string
    children: ReactNode
}) {
    return (
        <View accessibilityLabel={title} className="gap-4">
            <Text
                accessibilityRole="header"
                className="font-medium text-muted-foreground text-xs uppercase tracking-[0.18em]"
            >
                {title}
            </Text>
            {children}
        </View>
    )
}

export function SheetUnreachableBanner() {
    const { reconnect } = useHomeControl()
    return (
        <View
            accessibilityRole="alert"
            className="gap-3 rounded-sm border border-warning/40 bg-warning/10 p-4"
        >
            <View className="gap-1">
                <Text className="font-medium text-foreground">
                    Showing the last known state
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    The Controller can’t be reached, so these values may be out
                    of date and changes are off until it’s back. Nothing is
                    saved to send later.
                </Text>
            </View>
            <View className="flex-row">
                <Button
                    onPress={reconnect}
                    title="Try again"
                    variant="outline"
                />
            </View>
        </View>
    )
}
