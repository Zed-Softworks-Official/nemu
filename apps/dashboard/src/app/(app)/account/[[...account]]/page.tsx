import { UserProfile } from '@clerk/nextjs'
import { auth } from '@clerk/nextjs/server'

export default async function AccountPage() {
    await auth.protect()

    return (
        <UserProfile
            appearance={{
                elements: {
                    rootBox: { width: '100%' },
                    cardBox: { width: '100%', maxWidth: 'none' },
                    navbarButton__billing: { display: 'none' },
                },
            }}
        />
    )
}
