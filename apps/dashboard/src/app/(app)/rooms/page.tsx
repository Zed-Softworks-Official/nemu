import { auth } from '@clerk/nextjs/server'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { RoomsManager } from '~/components/dashboard/rooms-manager'

export default async function RoomsPage() {
    await auth.protect()

    return (
        <Page>
            <PageHeader
                description="Create, rename, and remove rooms used to organize your devices."
                title="Rooms"
            />
            <RoomsManager />
        </Page>
    )
}
