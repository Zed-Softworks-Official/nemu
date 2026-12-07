import type { ConnectionMode, SessionResponse } from '@nemu/protocol'

export class SharedSession {
    private readonly read: () => Promise<SessionResponse>
    private readonly listeners = new Set<() => void>()
    private mode: ConnectionMode | null = null
    private session: SessionResponse | null = null
    private connection = 0
    private started = false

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
        }
    }

    connect(mode: ConnectionMode): void {
        if (mode === this.mode) return
        this.mode = mode
        this.connection += 1
        this.started = false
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
            () => {}
        )
    }

    private notify(): void {
        for (const listener of this.listeners) listener()
    }
}
