import { auth } from '@clerk/nextjs/server'
import { BackupsPage } from '~/components/backups/backups-page'

export default async function Backups() {
    await auth.protect()

    return <BackupsPage />
}
