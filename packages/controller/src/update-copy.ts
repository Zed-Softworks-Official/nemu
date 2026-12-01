/**
 * How every Control surface words a running or finished Update, so the
 * dashboard and mobile say the same thing. Each surface lays it out itself.
 */
import type {
    RollbackReason,
    StepProgress,
    UpdateResult,
    UpdateStep,
} from '@nemu/protocol'

import type { FollowedUpdate } from './update-follower.ts'

/** The phases that replace the app with the Updating page. */
export type ShownUpdate = Extract<
    FollowedUpdate,
    { phase: 'updating' | 'restarting' | 'rollbackStuck' }
>

export function isShownUpdate(update: FollowedUpdate): update is ShownUpdate {
    switch (update.phase) {
        case 'updating':
        case 'restarting':
        case 'rollbackStuck':
            return true
        case 'idle':
        case 'finished':
        case 'unreachable':
            return false
        default: {
            const _exhaustive: never = update
            return _exhaustive
        }
    }
}

export const updateStepLabel: Record<UpdateStep, string> = {
    preparing: 'Preparing',
    installing: 'Installing',
    checkingHealth: 'Checking health',
    rollingBack: 'Rolling back',
}

/** Owners only: why the Home went back to its previous Release. */
export const rollbackReasonCopy: Record<RollbackReason, string> = {
    healthCheckFailed: 'The new Release didn’t pass its health check.',
    recreateFailed: 'The new Release’s services didn’t start.',
    snapshotFailed:
        'The Controller couldn’t save a copy of the current Release first.',
    ownerRequested: 'An Owner asked to roll back.',
    commitFailed:
        'The Controller couldn’t finish switching to the new Release.',
}

/** Whether the step has measured anything yet. */
export function stepMeasured({ total }: StepProgress): boolean {
    return total > 0
}

export function stepPercent({ done, total }: StepProgress): number {
    if (total <= 0) return 0
    return Math.min(100, Math.round((done / total) * 100))
}

/** Progress through a step, in that step's own unit. */
export function stepProgressCopy(
    step: UpdateStep,
    progress: StepProgress
): string {
    switch (step) {
        case 'checkingHealth':
            return `${progress.done} of ${progress.total} seconds healthy`
        case 'installing':
            return `${progress.done} of ${progress.total} services`
        case 'preparing':
        case 'rollingBack':
            return `${stepPercent(progress)}%`
        default: {
            const _exhaustive: never = step
            return _exhaustive
        }
    }
}

/** The short notice when an Update ends. Only Owners get the version. */
export function updateFinishedNotice(result: UpdateResult): string {
    switch (result.outcome) {
        case 'installed':
            return result.platformVersion
                ? `Updated to ${result.platformVersion}`
                : 'Updated'
        case 'rolledBack':
            return 'Rolled back'
        case 'rollbackStuck':
            return 'The rollback is stuck'
        default: {
            const _exhaustive: never = result
            return _exhaustive
        }
    }
}

/** How the last Update ended, for Release settings. */
export function lastUpdateCopy(result: UpdateResult): string {
    switch (result.outcome) {
        case 'installed':
            return result.platformVersion
                ? `Installed Release ${result.platformVersion}`
                : 'Installed a new Release'
        case 'rolledBack':
            return 'Rolled back'
        case 'rollbackStuck':
            return 'The rollback could not finish'
        default: {
            const _exhaustive: never = result
            return _exhaustive
        }
    }
}
