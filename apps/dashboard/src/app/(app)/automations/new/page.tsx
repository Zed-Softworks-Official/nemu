import { auth } from '@clerk/nextjs/server'
import { AutomationEditor } from '~/components/automations/automation-editor'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function NewAutomationPage() {
    await auth.protect()

    return (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
            <PageHeader
                description="Choose what starts it, when it may run, and what it does."
                title="New Automation"
            />
            <AutomationsGate>
                <AutomationEditor />
            </AutomationsGate>
        </div>
    )
}
