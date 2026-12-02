import { type LanUpdateStatus, lanUpdateStatusSchema } from '@nemu/protocol'
import type { AttachLinkPipe, LinkPipe } from './local-link.ts'
import { linkClosed } from './local-link.ts'

export type UpdaterLinkOptions = {
    /**
     * How often an idle link says it is still there. The Updater closes a
     * link that has sent it nothing for 120 s.
     */
    keepaliveMs?: number
    /** How long a status read waits for the Updater. */
    readTimeoutMs?: number
}

type Waiting = {
    resolve(status: LanUpdateStatus): void
    reject(error: unknown): void
}

/**
 * The browser's link to the Updater (ADR-0044), which Core set up and
 * vouched for. It carries only the ADR-0043 status body: each
 * `{"type":"status"}` is answered with it, in order.
 */
export class UpdaterLink {
    private readonly pipe: LinkPipe
    private readonly ended = new AbortController()
    private readonly waiting: Waiting[] = []
    private readonly keepalive: ReturnType<typeof setInterval>
    private readonly readTimeoutMs: number

    constructor(attach: AttachLinkPipe, options: UpdaterLinkOptions = {}) {
        this.readTimeoutMs = options.readTimeoutMs ?? 2_000
        this.pipe = attach({
            message: (text) => this.receive(text),
            close: () => this.end(),
        })
        this.keepalive = setInterval(
            () => this.write({ type: 'keepalive' }),
            options.keepaliveMs ?? 30_000
        )
    }

    /** Aborted once the link has closed, from either end. */
    get closed(): AbortSignal {
        return this.ended.signal
    }

    isOpen(): boolean {
        return !this.ended.signal.aborted
    }

    close(): void {
        if (!this.isOpen()) return
        this.pipe.close()
        this.end()
    }

    /** The Updater's status body, or a rejection once the link fails. */
    readStatus(): Promise<LanUpdateStatus> {
        return new Promise((resolve, reject) => {
            if (!this.isOpen()) return reject(linkClosed())
            const timer = setTimeout(() => {
                const index = this.waiting.indexOf(waiting)
                if (index >= 0) this.waiting.splice(index, 1)
                reject(linkClosed())
            }, this.readTimeoutMs)
            const waiting: Waiting = {
                resolve: (status) => {
                    clearTimeout(timer)
                    resolve(status)
                },
                reject: (error) => {
                    clearTimeout(timer)
                    reject(error)
                },
            }
            this.waiting.push(waiting)
            this.write({ type: 'status' })
        })
    }

    private receive(text: string): void {
        let status: LanUpdateStatus
        try {
            status = lanUpdateStatusSchema.parse(JSON.parse(text))
        } catch {
            return
        }
        this.waiting.shift()?.resolve(status)
    }

    private write(message: { type: string }): void {
        try {
            this.pipe.send(JSON.stringify(message))
        } catch {
            this.end()
        }
    }

    private end(): void {
        if (!this.isOpen()) return
        clearInterval(this.keepalive)
        this.ended.abort()
        for (const waiting of this.waiting.splice(0)) {
            waiting.reject(linkClosed())
        }
    }
}
