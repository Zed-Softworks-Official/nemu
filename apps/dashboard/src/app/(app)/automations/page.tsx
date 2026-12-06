import { auth } from '@clerk/nextjs/server'
import {
    AutomationList,
    HomeTimezoneSetup,
} from '~/components/automations/automation-list'
import { AutomationsGate } from '~/components/automations/automations-gate'
import { PageHeader } from '~/components/dashboard/page-header'

export default async function AutomationsPage() {
    await auth.protect()

    return (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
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
        </div>
    )
}
