import { styled } from 'nativewind'
import { ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { AccessClientApprovals } from '~/components/access-client-approvals'
import { BackupSettings } from '~/components/backup-settings'
import { HomeAccessSettings } from '~/components/home-access-settings'
import { HomeTimeAndPlace } from '~/components/home-time-and-place'
import { MembershipRoleProvider } from '~/components/membership-role'
import { ReleaseSettings } from '~/components/release-settings'
import { ScreenHeader } from '~/components/screen-header'

const StyledSafeAreaView = styled(SafeAreaView)

export default function SettingsScreen() {
    // One role read for every Owner-only part of Settings.
    return (
        <MembershipRoleProvider>
            <View className="flex-1 bg-background">
                <StyledSafeAreaView className="flex-1">
                    <ScrollView contentContainerClassName="gap-6 p-8">
                        <ScreenHeader title="Settings" />
                        <ReleaseSettings />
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
