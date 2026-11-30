import { ChevronRight } from 'lucide-react-native'
import { styled } from 'nativewind'
import { useState } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { ClaimControllerScreen } from '~/components/claim-controller-screen'
import { useHomeSession } from '~/components/home-session'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

const StyledSafeAreaView = styled(SafeAreaView)

/** A pending Invitation, as the Controller signed it (NEM-135). */
export type PendingInvitation = {
    controllerId: string
    invitationId: string
    homeName: string
    /** The Controller's issued LAN hostname, where the phone looks for it. */
    lanHostname?: string
}

/**
 * Pending Invitations to Homes this Account is not a Member of yet. Joining
 * pairs this phone on the Home's network; the Invitation is the approval.
 */
function Invitations(props: { invitations: PendingInvitation[] }) {
    const { homes, joinHome } = useHomeSession()
    const open = props.invitations.filter(
        (invitation) =>
            !homes?.some(
                (home) => home.controllerId === invitation.controllerId
            )
    )
    return open.map((invitation) => (
        <View
            className="gap-3 rounded-sm border border-border p-4"
            key={`${invitation.controllerId}/${invitation.invitationId}`}
        >
            <Text className="font-medium text-foreground text-sm">
                You’re invited to {invitation.homeName}. Accept it at home.
            </Text>
            <View className="flex-row">
                <Button
                    onPress={() =>
                        joinHome(
                            {
                                controllerId: invitation.controllerId,
                                name: invitation.homeName,
                                lanHostname: invitation.lanHostname,
                            },
                            'invitation'
                        )
                    }
                    title={`Join ${invitation.homeName}`}
                />
            </View>
        </View>
    ))
}

export function SelectHomeScreen(props: { invitations?: PendingInvitation[] }) {
    const { homes, selectHome } = useHomeSession()
    const [claiming, setClaiming] = useState(false)
    const invitations = props.invitations ?? []

    if (claiming) {
        return <ClaimControllerScreen onBack={() => setClaiming(false)} />
    }

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 gap-6 p-8">
                <View className="gap-1.5">
                    <Text
                        accessibilityRole="header"
                        className="font-semibold text-3xl text-foreground"
                    >
                        Choose a Home
                    </Text>
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        Commands from this phone go to the Home you choose. You
                        can switch Homes later in Settings.
                    </Text>
                </View>

                <ScrollView contentContainerClassName="gap-3">
                    {homes && homes.length === 0 ? (
                        <View className="gap-2 rounded-sm border border-border p-4">
                            <Text className="font-medium text-foreground">
                                No Homes yet
                            </Text>
                            <Text className="text-muted-foreground text-sm leading-relaxed">
                                Set up a new Controller, or join a Home you’re
                                invited to, while you are on the Home’s Wi-Fi
                                network.
                            </Text>
                        </View>
                    ) : null}
                    {(homes ?? []).map((home) => (
                        <Pressable
                            accessibilityHint="Uses this Home for this phone"
                            accessibilityLabel={home.name}
                            accessibilityRole="button"
                            className="flex-row items-center justify-between gap-4 rounded-sm border border-border p-4 active:bg-muted"
                            key={home.controllerId}
                            onPress={() => selectHome(home.controllerId)}
                        >
                            <Text
                                className="min-w-0 flex-1 font-medium text-foreground text-lg"
                                numberOfLines={1}
                            >
                                {home.name}
                            </Text>
                            <ChevronRight
                                color={colors.mutedForeground}
                                size={20}
                            />
                        </Pressable>
                    ))}
                    <Invitations invitations={invitations} />
                    <View className="flex-row">
                        <Button
                            onPress={() => setClaiming(true)}
                            title="Set up a new Controller"
                            variant="outline"
                        />
                    </View>
                </ScrollView>
            </StyledSafeAreaView>
        </View>
    )
}
