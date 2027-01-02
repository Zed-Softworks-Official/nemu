import {
    isRecord,
    isTime,
    type PlanStanding,
    planStanding,
} from './clerkBilling'

export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000

function base64Bytes(text: string): Uint8Array<ArrayBuffer> | null {
    try {
        return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
    } catch {
        return null
    }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
    return diff === 0
}

export async function verifyWebhook(
    secret: string,
    headers: Headers,
    body: string,
    now = Date.now()
): Promise<boolean> {
    const id = headers.get('svix-id')
    const timestamp = headers.get('svix-timestamp')
    const signatures = headers.get('svix-signature')
    if (!id || !timestamp || !signatures || !/^\d+$/.test(timestamp)) {
        return false
    }
    if (Math.abs(now - Number(timestamp) * 1000) > WEBHOOK_TOLERANCE_MS) {
        return false
    }
    const key = base64Bytes(secret.replace(/^whsec_/, ''))
    if (!key || key.length === 0) return false

    const hmac = await crypto.subtle.importKey(
        'raw',
        key,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    )
    const expected = new Uint8Array(
        await crypto.subtle.sign(
            'HMAC',
            hmac,
            new TextEncoder().encode(`${id}.${timestamp}.${body}`)
        )
    )
    let valid = false
    for (const entry of signatures.split(' ')) {
        const [version, signature] = entry.split(',', 2)
        if (version !== 'v1' || !signature) continue
        const given = base64Bytes(signature)
        if (given && constantTimeEqual(given, expected)) valid = true
    }
    return valid
}

export type PlanEvent =
    | {
          kind: 'plan'
          accountId: string
          standing: PlanStanding
          eventAt: number
      }
    | {
          kind: 'forget'
          accountId: string
          eventAt: number
      }
    | { kind: 'unknown_plan'; slug: string | null }
    | { kind: 'ignored' }

const SUBSCRIPTION_EVENTS = new Set([
    'subscription.created',
    'subscription.updated',
    'subscription.active',
    'subscription.pastDue',
])

export function planEvent(event: unknown, now = Date.now()): PlanEvent | null {
    if (!isRecord(event) || typeof event.type !== 'string') return null
    const data = event.data
    if (event.type === 'user.deleted') {
        if (
            !isRecord(data) ||
            typeof data.id !== 'string' ||
            !isTime(event.timestamp)
        ) {
            return null
        }
        return { kind: 'forget', accountId: data.id, eventAt: event.timestamp }
    }
    if (!SUBSCRIPTION_EVENTS.has(event.type)) return { kind: 'ignored' }
    if (
        !isRecord(data) ||
        !isRecord(data.payer) ||
        typeof data.payer.user_id !== 'string' ||
        !Array.isArray(data.items) ||
        !isTime(event.timestamp)
    ) {
        return null
    }
    const standing = planStanding(data.items, now)
    if ('unknownSlug' in standing) {
        return { kind: 'unknown_plan', slug: standing.unknownSlug }
    }
    return {
        kind: 'plan',
        accountId: data.payer.user_id,
        standing,
        eventAt: event.timestamp,
    }
}
