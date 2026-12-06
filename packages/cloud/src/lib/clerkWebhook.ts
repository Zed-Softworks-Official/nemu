import { bestPlan, type Plan, planForSlug } from './plans'

// Clerk webhooks (NEM-462) are signed the Svix (Standard Webhooks) way:
// HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${body}` with the secret
// after `whsec_`, base64, sent as space-separated `v1,<signature>` entries.

/** How far a webhook's timestamp may be from now. */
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

/** Whether the request carries a valid, fresh signature over `body`. */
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
        // Check every entry, so the time taken says nothing about which.
        if (given && constantTimeEqual(given, expected)) valid = true
    }
    return valid
}

export type PlanEvent =
    | {
          kind: 'plan'
          accountId: string
          plan: Plan
          /** When Clerk created the event, Unix milliseconds. */
          eventAt: number
      }
    | {
          kind: 'forget'
          accountId: string
          /** When Clerk created the deletion event, Unix milliseconds. */
          eventAt: number
      }
    | { kind: 'ignored' }

const SUBSCRIPTION_EVENTS = new Set([
    'subscription.created',
    'subscription.updated',
    'subscription.active',
    'subscription.pastDue',
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

const isEventTime = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * What a Clerk event says about an Account's Plan, or null when it is not
 * an event of the shape its type promises.
 */
export function planEvent(event: unknown): PlanEvent | null {
    if (!isRecord(event) || typeof event.type !== 'string') return null
    const data = event.data
    if (event.type === 'user.deleted') {
        if (
            !isRecord(data) ||
            typeof data.id !== 'string' ||
            !isEventTime(event.timestamp)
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
        !isEventTime(event.timestamp)
    ) {
        return null
    }
    const plans = data.items
        .filter(
            (item): item is Record<string, unknown> =>
                isRecord(item) && item.status === 'active'
        )
        .map((item) =>
            planForSlug(isRecord(item.plan) ? item.plan.slug : undefined)
        )
    return {
        kind: 'plan',
        accountId: data.payer.user_id,
        plan: bestPlan(plans),
        eventAt: event.timestamp,
    }
}
