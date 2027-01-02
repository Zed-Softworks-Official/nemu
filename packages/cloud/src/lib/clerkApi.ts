import { z } from 'zod'
import { normalizeEmail } from './email'

const API = 'https://api.clerk.com/v1'

const user = z.object({
    primary_email_address_id: z.string().nullable(),
    email_addresses: z.array(
        z.object({
            id: z.string(),
            email_address: z.string(),
            verification: z.object({ status: z.string() }).nullable(),
        })
    ),
})

export async function verifiedPrimaryEmail(
    accountId: string
): Promise<string | null> {
    const secret = process.env.CLERK_SECRET_KEY
    if (!secret) throw new Error('CLERK_SECRET_KEY is not set')
    const response = await fetch(
        `${API}/users/${encodeURIComponent(accountId)}`,
        { headers: { Authorization: `Bearer ${secret}` } }
    )
    if (!response.ok) throw new Error(`Clerk answered ${response.status}`)
    const parsed = user.safeParse(await response.json())
    if (!parsed.success) throw new Error('Clerk sent an unexpected user')
    const primary = parsed.data.email_addresses.find(
        (email) => email.id === parsed.data.primary_email_address_id
    )
    return primary?.verification?.status === 'verified'
        ? normalizeEmail(primary.email_address)
        : null
}
