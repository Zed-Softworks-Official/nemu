import { api, useConvexAuth } from '@nemu/cloud'
import { usePlansOf } from '@nemu/controller/plan-hooks'
import { homeName, type PlansApi, planCopy } from '@nemu/controller/plans'
import { styled } from 'nativewind'
import { ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { useHomeSession } from '~/components/home-session'
import { PlanView } from '~/components/plan-view'
import { ScreenHeader } from '~/components/screen-header'
import { useToday } from '~/lib/today'

const plansApi: PlansApi = {
    overview: api.plans.overview,
    home: api.plans.home,
}

const StyledSafeAreaView = styled(SafeAreaView)

export default function PlanScreen() {
    const { activeHome } = useHomeSession()
    const { isAuthenticated } = useConvexAuth()
    const today = useToday()
    const plans = usePlansOf({
        api: plansApi,
        controllerId: activeHome?.controllerId ?? null,
        signedIn: isAuthenticated,
    })
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1">
                <ScrollView contentContainerClassName="gap-6 p-8">
                    <ScreenHeader title={planCopy.title} />
                    <PlanView
                        home={activeHome ? homeName(activeHome) : 'This Home'}
                        key={today}
                        plans={plans}
                    />
                </ScrollView>
            </StyledSafeAreaView>
        </View>
    )
}
