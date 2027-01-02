import { auth } from '@clerk/nextjs/server'
import { NewRoomButton } from '~/components/dashboard/new-room'
import { Page } from '~/components/dashboard/page'
import { PageHeader } from '~/components/dashboard/page-header'
import { RoomsManager } from '~/components/dashboard/rooms-manager'

export default async function RoomsPage() {
    await auth.protect()

    return (
        <Page>
            <PageHeader
                actions={<NewRoomButton />}
                description="Create, rename and delete the Rooms that group your Devices."
                title="Rooms"
            />
            <RoomsManager />
        </Page>
    )
}
