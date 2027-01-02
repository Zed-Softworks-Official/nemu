import { constantTimeEqual } from './secrets'

export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000

function base64Bytes(text: string): Uint8Array<ArrayBuffer> | null {
    try {
        return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
    } catch {
        return null
    }
}

export async function verifyWebhook(
    sender: 'svix' | 'webhook',
    secret: string,
    headers: Headers,
    body: string,
    now = Date.now()
): Promise<boolean> {
    const id = headers.get(`${sender}-id`)
    const timestamp = headers.get(`${sender}-timestamp`)
    const signatures = headers.get(`${sender}-signature`)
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
