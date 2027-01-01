import { pairingCopy } from '@nemu/controller'
import { ChevronRight, Home } from 'lucide-react-native'
import { styled } from 'nativewind'
import { useState } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { ClaimControllerScreen } from '~/components/claim-controller-screen'
import { useHomeSession } from '~/components/home-session'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

const StyledSafeAreaView = styled(SafeAreaView)

export type PendingInvitation = {
    controllerId: string
    invitationId: string
    homeName: string
}

function Invitations(props: { invitations: PendingInvitation[] }) {
    const { homes, joinHome } = useHomeSession()
    const open = props.invitations.filter(
        (invitation) =>
            !homes?.some(
                (home) => home.controllerId === invitation.controllerId
            )
    )
    return open.map((invitation) => (
        <Card
            className="gap-3"
            key={`${invitation.controllerId}/${invitation.invitationId}`}
        >
            <View className="gap-1">
                <Text className="font-medium text-base">
                    {pairingCopy.invited(invitation.homeName)}
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {pairingCopy.join}
                </Text>
            </View>
            <View className="flex-row">
                <Button
                    onPress={() =>
                        joinHome(
                            {
                                controllerId: invitation.controllerId,
                                name: invitation.homeName,
                            },
                            'invitation'
                        )
                    }
                    title={`Join ${invitation.homeName}`}
                    variant={open.length === 1 ? 'default' : 'outline'}
                />
            </View>
        </Card>
    ))
}

export function SelectHomeScreen(props: { invitations?: PendingInvitation[] }) {
    const { homes, selectHome } = useHomeSession()
    const [claiming, setClaiming] = useState(false)
    const invitations = props.invitations ?? []
    const noHomes = homes?.length === 0
    const setUp = (
        <Button
            onPress={() => setClaiming(true)}
            title="Set up a new Controller"
            variant="outline"
        />
    )

    if (claiming) {
        return <ClaimControllerScreen onBack={() => setClaiming(false)} />
    }

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 gap-6 p-8">
                <View className="gap-1">
                    <Text
                        accessibilityRole="header"
                        className="font-semibold text-3xl text-foreground"
                    >
                        Choose a Home
                    </Text>
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        Commands from this phone go to the Home you choose. You
                        can switch Homes later from the menu.
                    </Text>
                </View>

                <ScrollView contentContainerClassName="gap-3">
                    {noHomes ? (
                        <Empty
                            description="Set up a new Controller, or join a Home you’re invited to, while this phone is on the Home network."
                            icon={Home}
                            title="No Homes yet"
                        >
                            {setUp}
                        </Empty>
                    ) : null}
                    {(homes ?? []).map((home) => (
                        <Pressable
                            accessibilityHint="Uses this Home for this phone"
                            accessibilityLabel={home.name}
                            accessibilityRole="button"
                            className="flex-row items-center justify-between gap-4 rounded-sm border border-border bg-card p-4 active:bg-muted"
                            key={home.controllerId}
                            onPress={() => selectHome(home.controllerId)}
                        >
                            <Text
                                className="min-w-0 flex-1 font-medium text-base text-foreground"
                                numberOfLines={1}
                            >
                                {home.name}
                            </Text>
                            <ChevronRight
                                color={colors.mutedForeground}
                                size={16}
                            />
                        </Pressable>
                    ))}
                    <Invitations invitations={invitations} />
                    {noHomes ? null : <View className="flex-row">{setUp}</View>}
                </ScrollView>
            </StyledSafeAreaView>
        </View>
    )
}
