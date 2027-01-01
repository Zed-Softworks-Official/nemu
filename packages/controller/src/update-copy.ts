import {
    ApiError,
    type InstallOsReleaseErrorCode,
    installOsReleaseErrorCode,
    type OsFallBackReason,
    type OsUpdateResult,
    type OsUpdateStep,
    type RollbackReason,
    type StepProgress,
    type UpdateResult,
    type UpdateStep,
} from '@nemu/protocol'

import type { FollowedUpdate } from './followed-update.ts'
import { serviceLabel } from './system.ts'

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
        case 'osUpdating':
        case 'osRestarting':
        case 'osFinished':
        case 'osUnreachable':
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

export const rollbackReasonCopy: Record<RollbackReason, string> = {
    healthCheckFailed: 'The new Release didn’t pass its health check.',
    recreateFailed: 'The new Release’s services didn’t start.',
    snapshotFailed:
        'The Controller couldn’t save a copy of the current Release first.',
    ownerRequested: 'An Owner asked to roll back.',
    commitFailed:
        'The Controller couldn’t finish switching to the new Release.',
}

export function stepMeasured({ total }: StepProgress): boolean {
    return total > 0
}

export function stepPercent({ done, total }: StepProgress): number {
    if (total <= 0) return 0
    return Math.min(100, Math.round((done / total) * 100))
}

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

export const osUpdateStepLabel: Record<OsUpdateStep, string> = {
    downloading: 'Downloading',
    writing: 'Writing',
    readyToRestart: 'Waiting to restart',
    stoppingServices: 'Stopping services',
    restarting: 'Restarting',
    checkingHealth: 'Checking health',
    fallingBack: 'Going back to the previous version',
    unknown: 'Updating',
}

export function osUpdateStepProgressCopy(
    step: OsUpdateStep,
    progress: StepProgress
): string | null {
    if (!stepMeasured(progress)) return null
    return step === 'checkingHealth'
        ? `${progress.done} of ${progress.total} seconds healthy`
        : `${stepPercent(progress)}%`
}

export function osRestartingCopy(lastStep: OsUpdateStep | null): string {
    switch (lastStep) {
        case 'downloading':
        case 'writing':
            return 'The Controller isn’t answering. Waiting for it.'
        case 'fallingBack':
            return 'The Controller is restarting into the previous version. This can take several minutes.'
        default:
            return 'The Controller is restarting. This can take several minutes.'
    }
}

export const OS_UNREACHABLE_COPY =
    'The Controller didn’t come back after the OS update. Check that it has power and a network connection.'

export function osFallBackReasonCopy(reason: OsFallBackReason): string {
    switch (reason.kind) {
        case 'didNotStart':
            return 'The new version didn’t start.'
        case 'interrupted':
            return 'The Controller restarted before the new version was checked.'
        case 'unhealthy':
            return `${serviceLabel(reason.service)} didn’t work on the new version.`
        case 'notConfirmed':
            return `The Controller couldn’t keep the new version: ${reason.error}`
        default: {
            const _exhaustive: never = reason
            return _exhaustive
        }
    }
}

export function osUpdateFinishedNotice(result: OsUpdateResult): string {
    switch (result.outcome) {
        case 'installed':
            return result.osVersion
                ? `Nemu OS updated to ${result.osVersion}`
                : 'Nemu OS updated'
        case 'fellBack':
            return 'The OS update didn’t work. The previous version is running again.'
        case 'failed':
            return 'The OS update failed. Nothing changed.'
        default: {
            const _exhaustive: never = result
            return _exhaustive
        }
    }
}

const INSTALL_OS_RELEASE_REFUSALS: Record<InstallOsReleaseErrorCode, string> = {
    owner_required: 'Only an Owner can install an OS release.',
    updater_unavailable: 'The Updater isn’t answering. Try again in a minute.',
    update_running: 'An Update is running. Try again after it.',
    os_update_running: 'An OS update is already running.',
    backup_running: 'A Home backup is running. Try again after it.',
    restore_running: 'A Home restore is running. Try again after it.',
    restart_running: 'A service is restarting. Try again after it.',
    controller_busy: 'The Controller is busy. Try again in a minute.',
    update_unfinished:
        'An Update that was cut off isn’t finished. Try again after it.',
    rollback_unfinished: 'A rollback isn’t finished. Try again after it.',
    maintenance: 'The Home is in Maintenance mode. Try again after it.',
    commissioning_running: 'A Device is being added. Try again after it.',
    os_release_check_failed: 'The Controller couldn’t check for an OS release.',
    no_os_release: 'There’s no OS release to install.',
}

export function installOsReleaseRefusalCopy(error: unknown): string | null {
    if (!(error instanceof ApiError)) return null
    const code = Object.values(installOsReleaseErrorCode).find(
        (known) => known === error.code
    )
    return code ? INSTALL_OS_RELEASE_REFUSALS[code] : null
}
