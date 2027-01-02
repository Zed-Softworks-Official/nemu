import type {
    LanUpdateStatus,
    SessionRole,
    UpdateStatusResponse,
} from '@nemu/protocol'

import {
    afterSilence,
    carriesOwnerDetails,
    expectedUpdate,
    type FollowedUpdate,
    type KnownBefore,
    knownFrom,
    type LastSeenUpdate,
    readCore,
    readLan,
    silentState,
    withoutOwnerDetails,
} from './followed-update.ts'

export interface UpdateMemoryStore {
    load(controllerId: string): Promise<LastSeenUpdate | null>
    save(controllerId: string, update: LastSeenUpdate | null): Promise<void>
}

export function createMemoryUpdateMemoryStore(): UpdateMemoryStore {
    const updates = new Map<string, LastSeenUpdate>()
    return {
        load: async (controllerId) => updates.get(controllerId) ?? null,
        save: async (controllerId, update) => {
            if (update) updates.set(controllerId, update)
            else updates.delete(controllerId)
        },
    }
}

export const UPDATE_POLL_MS = 5_000
const UPDATE_START_GRACE_MS = 10 * 60_000
const RESTART_MAY_FOLLOW_MS = 60_000
const ASLEEP_AFTER_MS = 3 * 60_000

const SILENT_PHASES: ReadonlySet<FollowedUpdate['phase']> = new Set([
    'restarting',
    'unreachable',
    'osRestarting',
    'osUnreachable',
])

export type UpdateSource = {
    controllerId: () => string | null
    readReleaseStatus: () => Promise<UpdateStatusResponse>
    probeLan: () => Promise<LanUpdateStatus | null>
    readRole: () => Promise<SessionRole>
}

export class UpdateFollower {
    private readonly source: UpdateSource
    private readonly store: UpdateMemoryStore
    private state: FollowedUpdate = { phase: 'idle' }
    private seen: LastSeenUpdate | null = null
    private fromCore: FollowedUpdate | null = null
    private known: KnownBefore = {}
    private role: SessionRole | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private stopped = false
    private epoch = 0
    private listeningSince = 0
    private lastSilenceAt = 0
    private applying: Promise<void> = Promise.resolve()
    private readonly listeners = new Set<(update: FollowedUpdate) => void>()

    constructor(options: { source: UpdateSource; store: UpdateMemoryStore }) {
        this.source = options.source
        this.store = options.store
    }

    current(): FollowedUpdate {
        return this.state
    }

    subscribe(cb: (update: FollowedUpdate) => void): () => void {
        this.listeners.add(cb)
        cb(this.state)
        return () => {
            this.listeners.delete(cb)
        }
    }

    async resume(): Promise<void> {
        this.stopped = false
        const epoch = this.epoch
        const controllerId = this.source.controllerId()
        if (!controllerId || this.seen) return
        const seen = await this.store.load(controllerId).catch(() => null)
        if (epoch !== this.epoch || !seen || this.seen) return
        this.seen = seen
        if (seen.expectedUntil === undefined) {
            this.set(silentState(seen, seen.heardAt, seen.heardAt))
        }
        this.schedule()
    }

    async suspect(): Promise<void> {
        if (this.seen) return
        const epoch = this.epoch
        const lan = await this.source.probeLan().catch(() => null)
        await this.inTurn(epoch, async () => {
            if (!this.seen) await this.applyLan(lan, epoch)
        })
    }

    expectUpdate(kind: LastSeenUpdate['kind']): void {
        const epoch = this.epoch
        void this.inTurn(epoch, async () => {
            if (this.seen && this.seen.expectedUntil === undefined) {
                if (kind === 'osUpdate' && this.seen.kind === 'osUpdate') {
                    await this.hear({ ...this.seen, asked: true })
                }
                return
            }
            const now = Date.now()
            this.seen = expectedUpdate(
                kind,
                this.known,
                now,
                now + UPDATE_START_GRACE_MS
            )
            await this.save(this.seen)
        })
        this.clearTimer()
        void this.poll(epoch)
    }

    checkForUpdate(): void {
        if (this.stopped || this.seen) return
        this.clearTimer()
        void this.poll(this.epoch)
    }

    async observe(status: UpdateStatusResponse): Promise<void> {
        const epoch = this.epoch
        await this.inTurn(epoch, () => this.apply(status, epoch))
    }

    stop(): void {
        this.stopped = true
        this.epoch += 1
        this.forget()
        this.set({ phase: 'idle' })
    }

    private inTurn(epoch: number, step: () => Promise<void>): Promise<void> {
        this.applying = this.applying
            .then(() => (epoch === this.epoch ? step() : undefined))
            .catch(() => {})
        return this.applying
    }

    private async apply(
        status: UpdateStatusResponse,
        epoch: number
    ): Promise<void> {
        this.known = knownFrom(status)
        const reading = readCore(status, this.seen, Date.now())
        switch (reading.now) {
            case 'notFollowed':
                return
            case 'running': {
                await this.hear(reading.seen)
                if (epoch !== this.epoch) return
                const state = await this.shownToRole(reading.state, epoch)
                if (epoch !== this.epoch) return
                if (carriesOwnerDetails(state)) this.fromCore = state
                this.set(state)
                this.schedule()
                return
            }
            case 'awaitingStart':
                if (SILENT_PHASES.has(this.state.phase)) {
                    this.set({ phase: 'idle' })
                }
                if (Date.now() < (this.seen?.expectedUntil ?? 0)) {
                    this.schedule()
                } else {
                    this.forget()
                    void this.save(null)
                }
                return
            case 'readyToRestart':
                this.forget()
                await this.hear({
                    ...reading.seen,
                    expectedUntil: Date.now() + RESTART_MAY_FOLLOW_MS,
                })
                if (epoch !== this.epoch) return
                this.set({ phase: 'idle' })
                this.schedule()
                return
            case 'ended': {
                const state = await this.shownToRole(reading.state, epoch)
                if (epoch !== this.epoch) return
                this.forget()
                void this.save(null)
                this.set(state)
                if (readCore(status, null, Date.now()).now === 'running') {
                    this.schedule()
                }
                return
            }
            default: {
                const _exhaustive: never = reading
                return _exhaustive
            }
        }
    }

    private async poll(epoch: number): Promise<void> {
        let status: UpdateStatusResponse
        try {
            status = await this.source.readReleaseStatus()
        } catch {
            const lan = await this.source.probeLan().catch(() => null)
            await this.inTurn(epoch, () => this.applySilence(lan, epoch))
            return
        }
        await this.inTurn(epoch, () => this.apply(status, epoch))
    }

    private async applySilence(
        lan: LanUpdateStatus | null,
        epoch: number
    ): Promise<void> {
        if (await this.applyLan(lan, epoch)) return
        if (epoch !== this.epoch || !this.seen) return
        const now = Date.now()
        if (now - this.lastSilenceAt > ASLEEP_AFTER_MS)
            this.listeningSince = now
        this.lastSilenceAt = now
        const seen = afterSilence(this.seen, now)
        if (!seen) {
            this.forget()
            void this.save(null)
            return
        }
        if (seen !== this.seen) await this.hear(seen)
        if (epoch !== this.epoch) return
        this.set(silentState(seen, now, this.listeningSince))
        this.schedule()
    }

    private async applyLan(
        lan: LanUpdateStatus | null,
        epoch: number
    ): Promise<boolean> {
        const heard = readLan(
            lan,
            this.seen,
            this.fromCore,
            this.known,
            Date.now()
        )
        if (!heard) return false
        await this.hear(heard.seen)
        if (epoch !== this.epoch) return true
        this.set(heard.state)
        this.schedule()
        return true
    }

    private async hear(seen: LastSeenUpdate): Promise<void> {
        this.seen = seen
        await this.save(seen)
    }

    private forget(): void {
        this.clearTimer()
        this.seen = null
        this.fromCore = null
        this.role = null
    }

    private async save(update: LastSeenUpdate | null): Promise<void> {
        const controllerId = this.source.controllerId()
        if (!controllerId) return
        await this.store.save(controllerId, update).catch(() => {})
    }

    private async shownToRole(
        state: FollowedUpdate,
        epoch: number
    ): Promise<FollowedUpdate> {
        if (!carriesOwnerDetails(state)) return state
        return (await this.isOwner(epoch)) ? state : withoutOwnerDetails(state)
    }

    private async isOwner(epoch: number): Promise<boolean> {
        if (this.role) return this.role === 'owner'
        const role = await this.source.readRole().catch(() => null)
        if (epoch === this.epoch) this.role = role
        return role === 'owner'
    }

    private schedule(): void {
        this.clearTimer()
        if (this.stopped) return
        const epoch = this.epoch
        this.timer = setTimeout(() => {
            this.timer = null
            void this.poll(epoch)
        }, UPDATE_POLL_MS)
    }

    private clearTimer(): void {
        if (this.timer) clearTimeout(this.timer)
        this.timer = null
    }

    private set(state: FollowedUpdate): void {
        this.state = state
        for (const listener of this.listeners) listener(state)
    }
}
