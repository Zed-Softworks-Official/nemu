import {
    type LanUpdateStatus,
    type SessionRole,
    type StepProgress,
    type Update,
    type UpdateKind,
    type UpdateResult,
    type UpdateStatusResponse,
    type UpdateStep,
    updateKindSchema,
} from '@nemu/protocol'
import { z } from 'zod'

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

export const lastSeenUpdateSchema = z.object({
    kind: updateKindSchema,
    /** Epoch milliseconds when the Controller last answered about it. */
    heardAt: z.number(),
    /**
     * Set while an accepted install or rollback has not yet been seen to
     * start: epoch milliseconds when this client stops waiting for it.
     */
    expectedUntil: z.number().optional(),
    /** The Platform version before it, to tell when an older Controller finished. */
    platformVersion: z.string().optional(),
})

export type LastSeenUpdate = z.infer<typeof lastSeenUpdateSchema>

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

export const UPDATE_POLL_MS = 5_000
export const UPDATE_START_GRACE_MS = 10 * 60_000
export const UPDATE_SILENCE_LIMIT_MS = 45 * 60_000

const UPDATE_STEPS: Record<UpdateKind, UpdateStep[]> = {
    install: ['preparing', 'installing', 'checkingHealth'],
    rollback: ['rollingBack', 'checkingHealth'],
}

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
    private fromCore: Pick<
        Extract<FollowedUpdate, { phase: 'updating' }>,
        'kind' | 'steps' | 'ownerDetails'
    > | null = null
    private role: SessionRole | null = null
    private platformVersion: string | undefined
    private timer: ReturnType<typeof setTimeout> | null = null
    private stopped = false
    private epoch = 0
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
            this.set({ phase: 'restarting', kind: seen.kind })
        }
        this.schedule()
    }

    async suspect(): Promise<void> {
        if (this.seen) return
        const epoch = this.epoch
        const lan = await this.source.probeLan().catch(() => null)
        if (!lan?.updating) return
        await this.inTurn(epoch, async () => {
            if (this.seen) return
            if (await this.applyLan(lan, epoch)) this.schedule()
        })
    }

    expectUpdate(kind: UpdateKind): void {
        const epoch = this.epoch
        void this.inTurn(epoch, async () => {
            if (this.seen && this.seen.expectedUntil === undefined) return
            const now = Date.now()
            this.seen = {
                kind,
                heardAt: now,
                expectedUntil: now + UPDATE_START_GRACE_MS,
                ...(this.platformVersion !== undefined && {
                    platformVersion: this.platformVersion,
                }),
            }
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
        this.platformVersion = status.platformVersion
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
        const seen = this.seen
        if (!seen) return
        if (status.rollbackStuck) {
            await this.hear(seen.kind)
            if (epoch !== this.epoch) return
            this.set({ phase: 'rollbackStuck' })
            this.schedule()
            return
        }
        if (status.maintenanceMode) {
            await this.hear(seen.kind)
            if (epoch !== this.epoch) return
            this.set({ phase: 'restarting', kind: seen.kind })
            this.schedule()
            return
        }
        const releaseChanged =
            seen.platformVersion !== undefined &&
            seen.platformVersion !== status.platformVersion
        if (seen.expectedUntil !== undefined && !releaseChanged) {
            if (this.state.phase === 'restarting') this.set({ phase: 'idle' })
            if (Date.now() < seen.expectedUntil) {
                this.schedule()
            } else {
                this.forget()
                void this.save(null)
            }
            return
        }
        const result =
            status.lastUpdateResult ?? resultFromPlatformVersion(seen, status)
        const owner = result ? await this.isOwner(epoch) : false
        if (epoch !== this.epoch) return
        this.forget()
        void this.save(null)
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
        if (lan?.updating) {
            if (await this.applyLan(lan, epoch)) this.schedule()
            return
        }
        const seen = this.seen
        if (!seen) return
        this.set(
            Date.now() - seen.heardAt >= UPDATE_SILENCE_LIMIT_MS
                ? { phase: 'unreachable' }
                : { phase: 'restarting', kind: seen.kind }
        )
        this.schedule()
    }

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
        const platformVersion =
            this.seen?.platformVersion ?? this.platformVersion
        this.seen = {
            kind,
            heardAt: Date.now(),
            ...(platformVersion !== undefined && { platformVersion }),
        }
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

function resultFromPlatformVersion(
    seen: LastSeenUpdate,
    status: UpdateStatusResponse
): UpdateResult | null {
    if (
        seen.platformVersion === undefined ||
        seen.platformVersion === status.platformVersion
    ) {
        return null
    }
    return seen.kind === 'install'
        ? { outcome: 'installed', platformVersion: status.platformVersion }
        : { outcome: 'rolledBack' }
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
