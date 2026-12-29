import { auth } from '@clerk/nextjs/server'
import { AutomationEditor } from '~/components/automations/automation-editor'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function NewAutomationPage() {
    await auth.protect()

    return (
        <Page>
            <PageHeader
                back={{ href: '/automations', label: 'All Automations' }}
                description="Choose what starts it, when it may run, and what it does."
                title="New Automation"
            />
            <AutomationsGate>
                <AutomationEditor />
            </AutomationsGate>
        </Page>
    )
}
