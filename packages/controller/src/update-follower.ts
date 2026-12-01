import type {
    LanUpdateStatus,
    SessionRole,
    StepProgress,
    Update,
    UpdateKind,
    UpdateResult,
    UpdateStatusResponse,
    UpdateStep,
} from '@nemu/protocol'

/** What only an Owner may see of a running Update. */
export type UpdateOwnerDetails = Pick<
    Update,
    'targetPlatformVersion' | 'previousPlatformVersion' | 'reason'
>

/**
 * The Update the Controller reports, as this client last heard it.
 * - `restarting`: an Update runs, but nothing reports its step right now.
 * - `unreachable`: nothing has answered for `UPDATE_SILENCE_LIMIT_MS`.
 */
export type FollowedUpdate =
    | { phase: 'idle' }
    | {
          phase: 'updating'
          kind: UpdateKind
          steps: UpdateStep[]
          step: UpdateStep
          stepProgress: StepProgress
          /** Owners only, and only when the Controller sent them. */
          ownerDetails?: UpdateOwnerDetails
      }
    | { phase: 'restarting'; kind: UpdateKind }
    | { phase: 'rollbackStuck' }
    | { phase: 'finished'; result: UpdateResult }
    | { phase: 'unreachable' }

/** The Update this client last heard of, kept across app restarts. */
export type LastSeenUpdate = {
    kind: UpdateKind
    /** Epoch milliseconds when the Controller last answered about it. */
    heardAt: number
}

/**
 * Keeps the last-seen Update per Home, so a client that restarts while Core
 * is down still knows an Update runs. Each app supplies its own store.
 */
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

/** Each Core read makes the Updater read its files, so not too often. */
export const UPDATE_POLL_MS = 5_000
/** Longer than the Updater takes to pull a Release's images. */
export const UPDATE_START_GRACE_MS = 10 * 60_000
/** Longer than a snapshot, a failed health gate and its rollback. */
export const UPDATE_SILENCE_LIMIT_MS = 45 * 60_000

/** The steps the Updater runs for each kind, for when only 6369 answers. */
const UPDATE_STEPS: Record<UpdateKind, UpdateStep[]> = {
    install: ['preparing', 'installing', 'checkingHealth'],
    rollback: ['rollingBack', 'checkingHealth'],
}

export type UpdateSource = {
    controllerId: () => string | null
    /** Core's Release status, over whichever transport is attached. */
    readReleaseStatus: () => Promise<UpdateStatusResponse>
    /** The Updater's LAN Update status, or null when it does not answer. */
    probeLan: () => Promise<LanUpdateStatus | null>
    readRole: () => Promise<SessionRole>
}

/**
 * Follows whatever Update the Controller reports, whoever started it. It
 * polls only while an Update runs or is suspected; otherwise it learns of one
 * from the Release status reads the app makes (`observe`).
 */
export class UpdateFollower {
    private readonly source: UpdateSource
    private readonly store: UpdateMemoryStore
    private state: FollowedUpdate = { phase: 'idle' }
    /** The Update being followed; null while none is. */
    private seen: LastSeenUpdate | null = null
    /** What Core last said of it, for while only the LAN endpoint answers. */
    private fromCore: Pick<
        Extract<FollowedUpdate, { phase: 'updating' }>,
        'kind' | 'steps' | 'ownerDetails'
    > | null = null
    private role: SessionRole | null = null
    /** Until when an Update just requested may still start, epoch ms. */
    private expectedUntil: number | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    /** Set by `stop` and cleared by `resume`; nothing polls in between. */
    private stopped = false
    /**
     * Bumped by `stop`. A read started before then finds it changed and
     * drops its result.
     */
    private epoch = 0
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

    /** Picks up an Update this client saw before it restarted. */
    async resume(): Promise<void> {
        this.stopped = false
        const epoch = this.epoch
        const controllerId = this.source.controllerId()
        if (!controllerId || this.seen) return
        const seen = await this.store.load(controllerId).catch(() => null)
        if (epoch !== this.epoch || !seen || this.seen) return
        this.seen = seen
        this.set({ phase: 'restarting', kind: seen.kind })
        this.schedule()
    }

    /** Core did not answer: asks the Updater on the LAN whether one runs. */
    async suspect(): Promise<void> {
        if (this.seen) return
        const epoch = this.epoch
        const lan = await this.source.probeLan().catch(() => null)
        if (epoch !== this.epoch || !lan?.updating || this.seen) return
        if (await this.applyLan(lan, epoch)) this.schedule()
    }

    /**
     * An install or rollback was just requested. The Updater pulls images
     * before the Update starts, so this polls until it shows up or a grace
     * period passes.
     */
    expectUpdate(): void {
        this.expectedUntil = Date.now() + UPDATE_START_GRACE_MS
        this.clearTimer()
        void this.poll(this.epoch)
    }

    /**
     * A Command was refused because the Home is in maintenance: an Update
     * this client hasn't heard of may run, so read Release status now.
     */
    checkForUpdate(): void {
        if (this.stopped || this.seen) return
        this.clearTimer()
        void this.poll(this.epoch)
    }

    /** A Release status read, by the app or by this follower. */
    async observe(status: UpdateStatusResponse): Promise<void> {
        await this.apply(status, this.epoch)
    }

    stop(): void {
        this.stopped = true
        this.epoch += 1
        this.forget()
        this.expectedUntil = null
        this.set({ phase: 'idle' })
    }

    private async apply(
        status: UpdateStatusResponse,
        epoch: number
    ): Promise<void> {
        const { update } = status
        if (update) {
            await this.hear(update.kind)
            if (epoch !== this.epoch) return
            if (update.stuck) {
                this.set({ phase: 'rollbackStuck' })
            } else {
                const owner = await this.isOwner(epoch)
                if (epoch !== this.epoch) return
                const ownerDetails = owner ? ownerDetailsOf(update) : undefined
                this.fromCore = {
                    kind: update.kind,
                    steps: update.steps,
                    ...(ownerDetails && { ownerDetails }),
                }
                this.set({
                    phase: 'updating',
                    kind: update.kind,
                    steps: update.steps,
                    step: update.step,
                    stepProgress: update.stepProgress,
                    ...(ownerDetails && { ownerDetails }),
                })
            }
            this.schedule()
            return
        }
        if (!this.seen) {
            if (
                this.expectedUntil !== null &&
                Date.now() < this.expectedUntil
            ) {
                this.schedule()
            }
            return
        }
        const owner = await this.isOwner(epoch)
        if (epoch !== this.epoch) return
        this.forget()
        void this.save(null)
        const result = status.lastUpdateResult
        this.set(
            result
                ? {
                      phase: 'finished',
                      result: owner ? result : withoutOwnerDetails(result),
                  }
                : { phase: 'idle' }
        )
    }

    private async poll(epoch: number): Promise<void> {
        try {
            const status = await this.source.readReleaseStatus()
            if (epoch === this.epoch) await this.apply(status, epoch)
            return
        } catch {
            // Core is restarting, or this client cannot reach it.
        }
        const lan = await this.source.probeLan().catch(() => null)
        if (epoch !== this.epoch || !this.seen) return
        if (lan?.updating) {
            if (!(await this.applyLan(lan, epoch))) return
        } else if (lan) {
            const { kind } = this.seen
            await this.hear(kind)
            if (epoch !== this.epoch) return
            this.set({ phase: 'restarting', kind })
        } else if (Date.now() - this.seen.heardAt >= UPDATE_SILENCE_LIMIT_MS) {
            this.set({ phase: 'unreachable' })
        } else {
            this.set({ phase: 'restarting', kind: this.seen.kind })
        }
        this.schedule()
    }

    /** Returns false when the follower stopped while it applied `lan`. */
    private async applyLan(
        lan: Extract<LanUpdateStatus, { updating: true }>,
        epoch: number
    ): Promise<boolean> {
        const core = this.fromCore?.kind === lan.kind ? this.fromCore : null
        await this.hear(lan.kind)
        if (epoch !== this.epoch) return false
        const steps = core?.steps ?? UPDATE_STEPS[lan.kind]
        this.set({
            phase: 'updating',
            kind: lan.kind,
            steps: steps.includes(lan.step) ? steps : [...steps, lan.step],
            step: lan.step,
            stepProgress: lan.stepProgress,
            ...(core?.ownerDetails && { ownerDetails: core.ownerDetails }),
        })
        return true
    }

    private async hear(kind: UpdateKind): Promise<void> {
        this.expectedUntil = null
        this.seen = { kind, heardAt: Date.now() }
        await this.save(this.seen)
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

    /** A Membership whose role can't be read is treated as a Member. */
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

function ownerDetailsOf(update: Update): UpdateOwnerDetails | undefined {
    const { targetPlatformVersion, previousPlatformVersion, reason } = update
    const details: UpdateOwnerDetails = {
        ...(targetPlatformVersion !== undefined && { targetPlatformVersion }),
        ...(previousPlatformVersion !== undefined && {
            previousPlatformVersion,
        }),
        ...(reason !== undefined && { reason }),
    }
    return Object.keys(details).length > 0 ? details : undefined
}

function withoutOwnerDetails(result: UpdateResult): UpdateResult {
    return { outcome: result.outcome }
}
