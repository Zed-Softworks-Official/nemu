import {
    ApiError,
    type ConnectionMode,
    NOT_CONNECTED_ERROR_CODE,
    type SessionResponse,
} from '@nemu/protocol'
import { ZodError } from 'zod'

const FIRST_RETRY_MS = 2_000
const LONGEST_RETRY_MS = 30_000
const LOST_REQUEST_CODES = new Set([
    'network_error',
    'timeout',
    NOT_CONNECTED_ERROR_CODE,
])

function wasLost(error: unknown): boolean {
    if (error instanceof ApiError) return LOST_REQUEST_CODES.has(error.code)
    return !(error instanceof ZodError)
}

export class SharedSession {
    private readonly read: () => Promise<SessionResponse>
    private readonly listeners = new Set<() => void>()
    private mode: ConnectionMode | null = null
    private session: SessionResponse | null = null
    private connection = 0
    private started = false
    private retryMs = FIRST_RETRY_MS
    private retry: ReturnType<typeof setTimeout> | null = null

    constructor(read: () => Promise<SessionResponse>) {
        this.read = read
    }

    current(): SessionResponse | null {
        return this.session
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener)
        this.start()
        return () => {
            this.listeners.delete(listener)
            if (this.listeners.size === 0 && this.retry !== null) {
                this.cancelRetry()
                this.started = false
            }
        }
    }

    connect(mode: ConnectionMode): void {
        if (mode === this.mode) return
        this.mode = mode
        this.connection += 1
        this.started = false
        this.cancelRetry()
        this.retryMs = FIRST_RETRY_MS
        if (this.session !== null) {
            this.session = null
            this.notify()
        }
        this.start()
    }

    private start(): void {
        const live = this.mode === 'lan' || this.mode === 'relay'
        if (!live || this.started || this.listeners.size === 0) return
        this.started = true
        const connection = this.connection
        this.read().then(
            (session) => {
                if (connection !== this.connection) return
                this.session = session
                this.notify()
            },
            (error) => {
                if (connection !== this.connection || !wasLost(error)) return
                if (this.listeners.size === 0) {
                    this.started = false
                    return
                }
                this.retry = setTimeout(() => {
                    this.retry = null
                    this.started = false
                    this.start()
                }, this.retryMs)
                this.retryMs = Math.min(this.retryMs * 2, LONGEST_RETRY_MS)
            }
        )
    }

    private cancelRetry(): void {
        if (this.retry !== null) clearTimeout(this.retry)
        this.retry = null
    }

    private notify(): void {
        for (const listener of this.listeners) listener()
    }
}
