import { styled } from 'nativewind'
import { ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { AccessClientApprovals } from '~/components/access-client-approvals'
import { BackupSettings } from '~/components/backup-settings'
import { ConnectionNotice } from '~/components/connection-notice'
import { ControllerNetworkSettings } from '~/components/controller-network-settings'
import { HealthAlertSettings } from '~/components/health-alert-settings'
import { HomeAccessSettings } from '~/components/home-access-settings'
import { HomeNetworkSettings } from '~/components/home-network-settings'
import { HomeTimeAndPlace } from '~/components/home-time-and-place'
import { MembershipRoleProvider } from '~/components/membership-role'
import { ScreenHeader } from '~/components/screen-header'
import { UpdatesSettings } from '~/components/updates-settings'

const StyledSafeAreaView = styled(SafeAreaView)

export default function SettingsScreen() {
    return (
        <MembershipRoleProvider>
            <View className="flex-1 bg-background">
                <StyledSafeAreaView className="flex-1">
                    <ScrollView
                        automaticallyAdjustKeyboardInsets
                        contentContainerClassName="gap-6 p-8"
                        keyboardShouldPersistTaps="handled"
                    >
                        <ScreenHeader title="Settings" />
                        <ConnectionNotice readOnly />
                        <HomeNetworkSettings />
                        <UpdatesSettings />
                        <HealthAlertSettings />
                        <ControllerNetworkSettings />
                        <AccessClientApprovals />
                        <HomeTimeAndPlace />
                        <BackupSettings />
                        <HomeAccessSettings />
                    </ScrollView>
                </StyledSafeAreaView>
            </View>
        </MembershipRoleProvider>
    )
}
