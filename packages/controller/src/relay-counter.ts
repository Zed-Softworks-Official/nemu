export interface RelayCounter {
    next(): Promise<number>
    advancePast(highest: number): Promise<void>
}

export function createMemoryRelayCounter(start = 0): RelayCounter {
    let last = start
    return {
        next: async () => {
            last += 1
            return last
        },
        advancePast: async (highest) => {
            last = Math.max(last, highest)
        },
    }
}

export type RelayCounterLocks = {
    request<T>(name: string, callback: () => Promise<T>): Promise<T>
}

export type RelayCounterStorage = Pick<Storage, 'getItem' | 'setItem'>

export type WebRelayCounterOptions = {
    controllerId: string
    accessClientId: string
    locks?: RelayCounterLocks
    storage?: RelayCounterStorage
}

function browserLocks(): RelayCounterLocks | null {
    const nav = (globalThis as { navigator?: { locks?: RelayCounterLocks } })
        .navigator
    return nav?.locks ?? null
}

function browserStorage(): RelayCounterStorage | null {
    try {
        return (
            (globalThis as { localStorage?: RelayCounterStorage })
                .localStorage ?? null
        )
    } catch {
        return null
    }
}

const memoryCounters = new Map<string, RelayCounter>()

export function createWebRelayCounter(
    options: WebRelayCounterOptions
): RelayCounter {
    const locks = options.locks ?? browserLocks()
    const storage = options.storage ?? browserStorage()
    const key = `nemu.relayCounter.${options.controllerId}.${options.accessClientId}`
    if (!locks || !storage) {
        let counter = memoryCounters.get(key)
        if (!counter) {
            counter = createMemoryRelayCounter()
            memoryCounters.set(key, counter)
        }
        return counter
    }
    const read = (): number => {
        const value = Number(storage.getItem(key) ?? 0)
        return Number.isSafeInteger(value) && value > 0 ? value : 0
    }
    return {
        next: () =>
            locks.request(key, async () => {
                const value = read() + 1
                storage.setItem(key, String(value))
                return value
            }),
        advancePast: (highest) =>
            locks.request(key, async () => {
                if (highest > read()) storage.setItem(key, String(highest))
            }),
    }
}
