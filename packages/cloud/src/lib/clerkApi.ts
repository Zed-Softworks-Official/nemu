import { type PlanStanding, planStanding } from './clerkBilling'
import { isRecord } from './values'

const API = 'https://api.clerk.com/v1'
const PAGE = 500

async function get(path: string): Promise<{ status: number; body: unknown }> {
    const secret = process.env.CLERK_SECRET_KEY
    if (!secret) throw new Error('CLERK_SECRET_KEY is not set')
    const response = await fetch(`${API}${path}`, {
        headers: { Authorization: `Bearer ${secret}` },
    })
    if (response.status === 404) return { status: 404, body: null }
    if (!response.ok) throw new Error(`Clerk answered ${response.status}`)
    return { status: response.status, body: await response.json() }
}

export async function clerkAccountExists(accountId: string): Promise<boolean> {
    const { status } = await get(`/users/${encodeURIComponent(accountId)}`)
    return status !== 404
}

export async function clerkAccountIds(): Promise<string[]> {
    const ids: string[] = []
    for (;;) {
        const { body } = await get(
            `/users?limit=${PAGE}&offset=${ids.length}&order_by=%2Bcreated_at`
        )
        if (!Array.isArray(body)) throw new Error('Clerk sent no user list')
        for (const user of body) {
            if (!isRecord(user) || typeof user.id !== 'string') {
                throw new Error('Clerk sent a user without an ID')
            }
            ids.push(user.id)
        }
        if (body.length < PAGE) return ids
    }
}

export async function clerkStanding(accountId: string): Promise<PlanStanding> {
    const { status, body } = await get(
        `/users/${encodeURIComponent(accountId)}/billing/subscription`
    )
    if (status === 404) return { plan: 'community' }
    if (!isRecord(body) || !Array.isArray(body.subscription_items)) {
        throw new Error('Clerk sent no subscription items')
    }
    const standing = planStanding(body.subscription_items, Date.now())
    if ('unknownSlug' in standing) {
        throw new Error(`Unknown Clerk plan slug ${standing.unknownSlug}`)
    }
    return standing
}
