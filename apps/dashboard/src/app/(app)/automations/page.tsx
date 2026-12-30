import { auth } from '@clerk/nextjs/server'
import {
    AutomationList,
    HomeTimezoneSetup,
} from '~/components/automations/automation-list'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function AutomationsPage() {
    await auth.protect()

    return (
        <Page>
            <PageHeader
                description="Rules the Controller runs on its own: at set times, at sunrise or sunset, or when a Device changes."
                title="Automations"
            />
            <AutomationsGate>
                <div className="flex flex-col gap-6">
                    <HomeTimezoneSetup />
                    <AutomationList />
                </div>
            </AutomationsGate>
        </Page>
    )
}
