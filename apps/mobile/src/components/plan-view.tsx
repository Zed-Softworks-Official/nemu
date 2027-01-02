import type { PlansRead } from '@nemu/controller/plan-hooks'
import {
    accountPlanFacts,
    homePlanFacts,
    type PlanFact,
    planCopy,
    showsAccountPlan,
} from '@nemu/controller/plans'
import { type ReactNode, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { RetryButton } from '~/components/retry-button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

export function PlanView({ plans, home }: { plans: PlansRead; home: string }) {
    const [now] = useState(() => Date.now())
    if (plans.state === 'failed') {
        return (
            <Empty
                description={planCopy.loadFailedDetail}
                failed
                title={planCopy.loadFailed}
            >
                <RetryButton onRetry={plans.reload} />
            </Empty>
        )
    }
    if (plans.state === 'loading') {
        return (
            <View className="items-center gap-4 p-6">
                <ActivityIndicator color={colors.primary} />
                <Text className="text-center text-muted-foreground text-sm">
                    {planCopy.needsInternet}
                </Text>
            </View>
        )
    }
    const { overview, home: homePlan } = plans
    const { trialsEnabled } = overview
    return (
        <>
            {showsAccountPlan(overview, homePlan.role) ? (
                <Facts
                    facts={accountPlanFacts(overview)}
                    title={planCopy.yourPlan}
                />
            ) : null}
            <Facts
                facts={homePlanFacts(homePlan, { trialsEnabled, now })}
                title={home}
            >
                {homePlan.role === 'member' ? (
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        {planCopy.ownersOnly(home)}
                    </Text>
                ) : null}
            </Facts>
        </>
    )
}

function Facts({
    title,
    facts,
    children,
}: {
    title: string
    facts: PlanFact[]
    children?: ReactNode
}) {
    return (
        <Card className="gap-3">
            <Text accessibilityRole="header" className="font-medium text-lg">
                {title}
            </Text>
            {facts.map(({ label, value }) => (
                <View
                    accessibilityLabel={`${label}: ${value}`}
                    accessible
                    className="flex-row items-start justify-between gap-4"
                    key={label}
                >
                    <Text className="text-muted-foreground text-sm">
                        {label}
                    </Text>
                    <Text className="shrink text-right text-sm tabular-nums">
                        {value}
                    </Text>
                </View>
            ))}
            {children}
        </Card>
    )
}
