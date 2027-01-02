import { auth } from '@clerk/nextjs/server'
import { InvitePerson } from '~/components/invite-person'

export default async function InvitePage() {
    await auth.protect()

    return <InvitePerson />
}
