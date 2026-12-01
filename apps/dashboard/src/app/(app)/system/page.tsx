import { auth } from '@clerk/nextjs/server'
import { SystemDashboard } from '~/components/dashboard/system-dashboard'

export default async function SystemPage() {
    await auth.protect()

    return <SystemDashboard />
}
