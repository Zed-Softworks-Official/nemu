import type {
    RollbackReason,
    StepProgress,
    UpdateKind,
    UpdateResult,
    UpdateStep,
} from '@nemu/protocol'

export const UPDATE_KIND_TITLES: Record<UpdateKind, string> = {
    install: 'Installing an update',
    rollback: 'Rolling back to the previous Release',
}

export const UPDATE_STEP_LABELS: Record<UpdateStep, string> = {
    preparing: 'Preparing',
    installing: 'Installing',
    checkingHealth: 'Checking health',
    rollingBack: 'Rolling back',
}

export const ROLLBACK_REASON_WORDS: Record<RollbackReason, string> = {
    healthCheckFailed: 'The new Release didn’t pass its health check.',
    recreateFailed: 'The new Release’s services didn’t start.',
    snapshotFailed:
        'The Controller couldn’t save a copy of the current Release first.',
    ownerRequested: 'An Owner asked to roll back.',
    commitFailed:
        'The Controller couldn’t finish switching to the new Release.',
}

/** Progress through a step, in that step's own unit. */
export function stepProgressCopy(
    step: UpdateStep,
    { done, total }: StepProgress
): string {
    switch (step) {
        case 'checkingHealth':
            return `${done} of ${total} seconds healthy`
        case 'installing':
            return `${done} of ${total} services`
        case 'preparing':
        case 'rollingBack':
            return `${stepPercent({ done, total })}%`
        default: {
            const _exhaustive: never = step
            return _exhaustive
        }
    }
}

export function stepPercent({ done, total }: StepProgress): number {
    return Math.min(100, Math.round((done / total) * 100))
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
export function updateResultCopy(result: UpdateResult): string {
    switch (result.outcome) {
        case 'installed':
            return result.platformVersion
                ? `Installed ${result.platformVersion}`
                : 'Installed a new Release'
        case 'rolledBack':
            return 'Rolled back'
        case 'rollbackStuck':
            return 'Rollback stuck'
        default: {
            const _exhaustive: never = result
            return _exhaustive
        }
    }
}
