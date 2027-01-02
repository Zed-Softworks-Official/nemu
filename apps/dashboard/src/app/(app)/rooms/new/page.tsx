import { auth } from '@clerk/nextjs/server'
import { NewRoom } from '~/components/dashboard/new-room'

export default async function NewRoomPage() {
    await auth.protect()

    return <NewRoom />
}
