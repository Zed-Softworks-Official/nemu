import { ConvexError } from 'convex/values'

// Convex refusals carry a code and nothing else, so a refusal never echoes
// what it was sent (ADR-0001).

export function codedError<Code extends string>(
    code: Code
): ConvexError<{ code: Code }> {
    const error = new ConvexError({ code })
    error.message = code
    return error
}

/** A refusal's code, or null for anything else. */
export function errorCode(error: unknown): string | null {
    return error instanceof ConvexError &&
        typeof error.data === 'object' &&
        error.data !== null &&
        'code' in error.data
        ? String(error.data.code)
        : null
}
