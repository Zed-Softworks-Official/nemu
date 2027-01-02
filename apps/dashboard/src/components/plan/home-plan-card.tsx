import { api, useConvex } from '@nemu/cloud'
import {
    type HomePlan,
    homePlanFacts,
    type PlanOverview,
    planCopy,
    planRefusal,
    startTrialConfirmation,
} from '@nemu/controller/plans'
import {
    Card,
    CardAction,
    CardContent,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Notice } from '@nemu/ui/components/notice'
import { useState } from 'react'
import { ConfirmButton } from '~/components/confirm-button'
import { FactList } from './fact-list'

export function HomePlanCard({
    controllerId,
    name,
    home,
    offersTrial,
    overview,
}: {
    controllerId: string
    name: string
    home: HomePlan
    offersTrial: boolean
    overview: PlanOverview
}) {
    const convex = useConvex()
    const [starting, setStarting] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)

    async function startTrial() {
        setStarting(true)
        setRefusal(null)
        try {
            await convex.action(api.plans.startTrial, { controllerId })
        } catch (error) {
            setRefusal(planRefusal(error))
        } finally {
            setStarting(false)
        }
    }

    return (
        <Card>
            <CardHeader>
                <CardTitle className="min-w-0 break-words">
                    <h2>{name}</h2>
                </CardTitle>
                {offersTrial ? (
                    <CardAction>
                        <ConfirmButton
                            actionVariant="default"
                            busy={starting}
                            confirmation={startTrialConfirmation(name)}
                            onConfirm={() => void startTrial()}
                        >
                            Start Trial
                        </ConfirmButton>
                    </CardAction>
                ) : null}
            </CardHeader>
            <CardContent className="space-y-4">
                <FactList
                    facts={homePlanFacts(home, {
                        trialsEnabled: overview.trialsEnabled,
                        now: Date.now(),
                    })}
                />
                {home.role === 'member' ? (
                    <p className="text-muted-foreground">
                        {planCopy.ownersOnly(name)}
                    </p>
                ) : null}
                {refusal ? (
                    <Notice
                        description={refusal}
                        title="Couldn’t start the Trial"
                        tone="destructive"
                    />
                ) : null}
            </CardContent>
        </Card>
    )
}
