export const REPLAY_WINDOW_SIZE = 64

const WINDOW_MASK = (1n << 64n) - 1n

export type ReplayWindow = {
    readonly highest: number
    readonly seen: bigint
}

export const EMPTY_REPLAY_WINDOW: ReplayWindow = { highest: 0, seen: 0n }

export type ReplayRejection = 'replayed' | 'outside_window'

export type ReplayResult =
    | { ok: true; window: ReplayWindow }
    | { ok: false; reason: ReplayRejection }

export function acceptCounter(
    window: ReplayWindow,
    counter: number
): ReplayResult {
    if (!Number.isSafeInteger(counter) || counter < 1) {
        return { ok: false, reason: 'outside_window' }
    }
    if (counter > window.highest) {
        const shift = counter - window.highest
        const seen =
            shift >= REPLAY_WINDOW_SIZE
                ? 0n
                : (window.seen << BigInt(shift)) & WINDOW_MASK
        return { ok: true, window: { highest: counter, seen: seen | 1n } }
    }
    const age = window.highest - counter
    if (age >= REPLAY_WINDOW_SIZE) {
        return { ok: false, reason: 'outside_window' }
    }
    const bit = 1n << BigInt(age)
    if ((window.seen & bit) !== 0n) return { ok: false, reason: 'replayed' }
    return {
        ok: true,
        window: { highest: window.highest, seen: window.seen | bit },
    }
}
