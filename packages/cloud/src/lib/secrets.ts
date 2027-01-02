export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
    return diff === 0
}

async function sha256(text: string): Promise<Uint8Array> {
    return new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    )
}

export async function secretsMatch(
    given: string,
    expected: string
): Promise<boolean> {
    return constantTimeEqual(await sha256(given), await sha256(expected))
}
