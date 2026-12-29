import { auth } from '@clerk/nextjs/server'
import { EditAutomation } from '~/components/automations/automation-editor'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function EditAutomationPage({
    params,
}: {
    params: Promise<{ id: string }>
}) {
    await auth.protect()
    const { id } = await params

    return (
        <Page>
            <PageHeader
                back={{ href: `/automations/${id}`, label: 'Automation' }}
                description="Saving replaces the whole Automation for everyone in the Home."
                title="Edit Automation"
            />
            <AutomationsGate>
                <EditAutomation automationId={id} />
            </AutomationsGate>
        </Page>
    )
}
