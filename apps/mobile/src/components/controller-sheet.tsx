import { ServerOff } from 'lucide-react-native'
import { createContext, type ReactNode, useContext } from 'react'
import { ScrollView, View } from 'react-native'

import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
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
                            className="font-medium text-foreground text-xl"
                        >
                            {title}
                        </Text>
                        {detail ? (
                            <Text className="text-muted-foreground text-sm leading-relaxed">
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
            <Text accessibilityRole="header" className="font-medium text-lg">
                {title}
            </Text>
            {children}
        </View>
    )
}

export function SheetUnreachableBanner() {
    const { reconnect } = useHomeControl()
    return (
        <Notice
            description="The Controller can’t be reached, so these values may be out of date and changes are off until it’s back. Nothing is saved to send later."
            icon={ServerOff}
            title="Showing the last known state"
            tone="warning"
        >
            <Button onPress={reconnect} title="Try again" variant="outline" />
        </Notice>
    )
}
