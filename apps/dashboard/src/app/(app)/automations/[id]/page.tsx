import { auth } from '@clerk/nextjs/server'
import { AutomationDetails } from '~/components/automations/automation-details'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { Page } from '~/components/dashboard/page'

export default async function AutomationPage({
    params,
}: {
    params: Promise<{ id: string }>
}) {
    await auth.protect()
    const { id } = await params
    return (
        <Page>
            <AutomationsGate>
                <AutomationDetails automationId={id} />
            </AutomationsGate>
        </Page>
    )
}
