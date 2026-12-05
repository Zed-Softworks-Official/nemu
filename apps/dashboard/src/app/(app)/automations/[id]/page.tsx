import { auth } from '@clerk/nextjs/server'
import { AutomationDetails } from '~/components/automations/automation-details'
import { AutomationsGate } from '~/components/automations/automations-gate'

export default async function AutomationPage({
    params,
}: {
    params: Promise<{ id: string }>
}) {
    await auth.protect()
    const { id } = await params
    return (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
            <AutomationsGate>
                <AutomationDetails automationId={id} />
            </AutomationsGate>
        </div>
    )
}
