import { auth } from '@clerk/nextjs/server'
import { PlanPage } from '~/components/plan/plan-page'

export default async function Plan() {
    await auth.protect()

    return <PlanPage />
}
