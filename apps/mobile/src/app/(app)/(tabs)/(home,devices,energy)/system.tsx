import type { LoggedService } from '@nemu/protocol'
import { router, useIsFocused } from 'expo-router'
import { styled } from 'nativewind'
import { View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
    MembershipRoleProvider,
    useMembershipRole,
} from '~/components/membership-role'
import { ScreenHeader } from '~/components/screen-header'
import { SystemStatusView } from '~/components/system-status'

const StyledSafeAreaView = styled(SafeAreaView)

const openServiceLog = (service: LoggedService) =>
    router.push({ pathname: '/service-log/[service]', params: { service } })

export default function SystemScreen() {
    return (
        <MembershipRoleProvider>
            <System />
        </MembershipRoleProvider>
    )
}

function System() {
    const focused = useIsFocused()
    const owner = useMembershipRole() === 'owner'
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 gap-6 p-8">
                <ScreenHeader title="System" />
                <View className="min-h-0 flex-1">
                    <SystemStatusView
                        active={focused}
                        onOpenServiceLog={owner ? openServiceLog : undefined}
                    />
                </View>
            </StyledSafeAreaView>
        </View>
    )
}
