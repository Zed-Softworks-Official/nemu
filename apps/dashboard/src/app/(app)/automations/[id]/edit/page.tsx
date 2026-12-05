import { auth } from '@clerk/nextjs/server'
import { EditAutomation } from '~/components/automations/automation-editor'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function EditAutomationPage({
    params,
}: {
    params: Promise<{ id: string }>
}) {
    await auth.protect()
    const { id } = await params

    return (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
            <PageHeader
                description="Saving replaces the whole Automation for everyone in the Home."
                title="Edit Automation"
            />
            <AutomationsGate>
                <EditAutomation automationId={id} />
            </AutomationsGate>
        </div>
    )
}
