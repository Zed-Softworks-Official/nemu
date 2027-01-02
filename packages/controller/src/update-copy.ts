import {
    ApiError,
    type InstallOsReleaseErrorCode,
    type LocalReleaseStatus,
    type OsFallBackReason,
    type OsStatus,
    type OsUpdateResult,
    type OsUpdateStep,
    type RollbackReason,
    type StepProgress,
    type UpdateKind,
    type UpdateResult,
    type UpdateStatusResponse,
    type UpdateStep,
    type UpdateWindow,
    type UpdateWindowErrorCode,
} from '@nemu/protocol'
import type { AccessClientWord } from './copy.ts'
import { type FollowedUpdate, homeWorksDuring } from './followed-update.ts'
import { serviceLabel } from './system.ts'
import { currentTimezoneName } from './timezones.ts'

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

export const releaseUpdateTitle: Record<UpdateKind, string> = {
    install: 'Installing an update',
    rollback: 'Rolling back to the previous Release',
}

export const releaseUpdateTarget: Record<UpdateKind, string> = {
    install: 'Installing Release',
    rollback: 'Returning to Release',
}

export const CONTROLS_PAUSED = 'Controls are paused until the update finishes.'

export const RESTARTING_TITLE = 'Restarting…'
export const RESTARTING_AFTER_UPDATE =
    'The Controller is restarting. Nemu reconnects on its own.'

export const rollbackStuckCopy = {
    title: 'The rollback is stuck',
    retrying: 'The Controller couldn’t finish rolling back and is retrying.',
    tryAgain: 'The Controller keeps trying, or you can try again now.',
} as const

export const MAINTENANCE_MODE =
    'The Controller is in Maintenance mode while a Release is installed or rolled back.'

export const UPDATE_NOTICE_MS = 10_000

export const LAST_RELEASE_UPDATE = 'Last Release update'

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
            return rollbackStuckCopy.title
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

export type ShownOsUpdate = Extract<
    FollowedUpdate,
    { phase: 'osUpdating' | 'osRestarting' | 'osUnreachable' }
>

export function isShownOsUpdate(
    update: FollowedUpdate
): update is ShownOsUpdate {
    switch (update.phase) {
        case 'osUpdating':
        case 'osRestarting':
        case 'osUnreachable':
            return !update.inBackground
        default:
            return false
    }
}

export type OsUpdateView = {
    title: string
    step: string
    percent: number | null
    progress: string | null
    detail: string
    waiting: boolean
    leavable: 'homeWorks' | 'notAnswering' | 'unreachable' | null
}

const OS_STAGES = [
    'Downloading',
    'Installing',
    'Restarting',
    'Checking that everything works',
] as const

const UPDATING_TITLE = 'Updating your Controller'
const GOING_BACK_TITLE = 'Going back to the previous version'
const RESTARTING_DETAIL =
    'Your Home is unavailable until the Controller is back. The connection drops while it restarts and comes back by itself. This can take several minutes.'

function osStage(step: OsUpdateStep): string {
    const numbered = (index: number) =>
        `Step ${index + 1} of ${OS_STAGES.length}: ${OS_STAGES[index]}`
    switch (step) {
        case 'downloading':
            return numbered(0)
        case 'writing':
        case 'readyToRestart':
            return numbered(1)
        case 'stoppingServices':
        case 'restarting':
            return numbered(2)
        case 'checkingHealth':
            return numbered(3)
        case 'fallingBack':
            return 'Restarting'
        case 'unknown':
            return 'Updating'
        default: {
            const _exhaustive: never = step
            return _exhaustive
        }
    }
}

export function osUpdateView(update: ShownOsUpdate): OsUpdateView {
    switch (update.phase) {
        case 'osUpdating': {
            const { step, stepProgress } = update
            const homeWorks = homeWorksDuring(step)
            const measured = stepMeasured(stepProgress)
            return {
                title:
                    step === 'fallingBack' ? GOING_BACK_TITLE : UPDATING_TITLE,
                step: osStage(step),
                percent: measured ? stepPercent(stepProgress) : null,
                progress: measured
                    ? osStepProgressCopy(step, stepProgress)
                    : null,
                detail: homeWorks
                    ? 'Your Home keeps working until the Controller restarts.'
                    : step === 'checkingHealth'
                      ? 'Your Home is unavailable until this is done. If something doesn’t work, the Controller goes back to the version it had.'
                      : RESTARTING_DETAIL,
                waiting: true,
                leavable: homeWorks ? 'homeWorks' : null,
            }
        }
        case 'osRestarting': {
            const beforeRestart = homeWorksDuring(update.lastStep)
            return {
                title:
                    update.lastStep === 'fallingBack'
                        ? GOING_BACK_TITLE
                        : UPDATING_TITLE,
                step: beforeRestart
                    ? 'Waiting for the Controller'
                    : update.lastStep === 'fallingBack'
                      ? osStage('fallingBack')
                      : osStage('restarting'),
                percent: null,
                progress: null,
                detail: beforeRestart
                    ? 'The Controller isn’t answering. Nemu keeps trying, and the update goes on without this connection.'
                    : RESTARTING_DETAIL,
                waiting: true,
                leavable: beforeRestart ? 'notAnswering' : null,
            }
        }
        case 'osUnreachable':
            return {
                title: 'Your Controller didn’t come back',
                step: 'The Controller hasn’t answered since the update.',
                percent: null,
                progress: null,
                detail: 'Check that it has power and a network connection. Nemu keeps trying to reach it.',
                waiting: false,
                leavable: 'unreachable',
            }
        default: {
            const _exhaustive: never = update
            return _exhaustive
        }
    }
}

function osStepProgressCopy(step: OsUpdateStep, progress: StepProgress) {
    return step === 'checkingHealth'
        ? `${progress.done} of ${progress.total} seconds healthy`
        : `${stepPercent(progress)}%`
}

export function backgroundUpdateCopy(update: FollowedUpdate): string | null {
    return update.phase === 'osUpdating' && homeWorksDuring(update.step)
        ? `Downloading an update${
              stepMeasured(update.stepProgress)
                  ? ` (${stepPercent(update.stepProgress)}%)`
                  : ''
          }. Your Home keeps working.`
        : null
}

export function osFallBackReasonCopy(reason: OsFallBackReason): string {
    switch (reason.kind) {
        case 'didNotStart':
            return 'The new version didn’t start.'
        case 'interrupted':
            return 'The Controller restarted before the new version was checked.'
        case 'unhealthy':
            return `${serviceLabel(reason.service)} didn’t work on the new version.`
        case 'notConfirmed':
            return 'The Controller couldn’t switch to the new version for good.'
        default: {
            const _exhaustive: never = reason
            return _exhaustive
        }
    }
}

export function osUpdateResultCopy(result: OsUpdateResult): string {
    switch (result.outcome) {
        case 'installed':
            return 'Your Controller is up to date.'
        case 'fellBack':
            return 'The update didn’t work, so your Controller went back to the version it had. Nothing was lost. Nemu will try again with a later version.'
        case 'failed':
            return 'The last update didn’t go through. Nothing changed, and Nemu tries again by itself.'
        default: {
            const _exhaustive: never = result
            return _exhaustive
        }
    }
}

export function osUpdateNotice(
    update: FollowedUpdate,
    owner: boolean
): string | null {
    if (update.phase !== 'osFinished' || update.inBackground) return null
    return owner && update.result.outcome === 'fellBack'
        ? null
        : osUpdateResultCopy(update.result)
}

export const INSTALL_CONFIRMATION = {
    title: 'Install the update now?',
    detail: 'Your Home will be unavailable for a few minutes while the Controller restarts. If the update doesn’t work, the Controller goes back to the version it has now.',
} as const

export const INSTALL_ACCEPTED =
    'The update starts as soon as the Controller is free.'

export type WaitingUpdates = {
    title: string
    detail: string | null
    install: 'release' | 'osRelease' | null
}

export function waitingUpdates(
    installed: LocalReleaseStatus,
    checked: UpdateStatusResponse | null,
    now = Date.now(),
    local = localTimezone()
): WaitingUpdates {
    const os = (checked ?? installed).os
    const release = checked?.newerReleaseAvailable === true
    const osRelease =
        os?.update?.step === 'readyToRestart' ||
        os?.osRelease.result === 'available'
    if (release) {
        const install = 'release'
        return os && osRelease
            ? {
                  title: 'Updates are waiting',
                  detail: `Nemu installs the first within the hour. ${restartCopy(os, now, local)}`,
                  install,
              }
            : {
                  title: 'An update is waiting',
                  detail: 'Nemu installs it within the hour.',
                  install,
              }
    }
    if (os && osRelease) {
        return {
            title: 'An update is waiting',
            detail: restartCopy(os, now, local),
            install: checked ? 'osRelease' : null,
        }
    }
    if (!checked) {
        return { title: 'Checking for updates…', detail: null, install: null }
    }
    return os?.osRelease.result === 'failed'
        ? {
              title: 'Nemu couldn’t check for every update',
              detail: 'It tries again within the hour.',
              install: null,
          }
        : {
              title: 'Your Controller is up to date',
              detail: null,
              install: null,
          }
}

function restartCopy(
    { restartExpectedAt, updateWindow }: OsStatus,
    now: number,
    local: string
): string {
    const { timezone } = updateWindow
    const inHomeTime = sameTimezone(timezone, local) ? '' : ' (Home time)'
    if (restartExpectedAt === undefined) {
        return `The Controller restarts to update in the Update window, ${updateWindowCopy(updateWindow)}${inHomeTime}.`
    }
    const at = Date.parse(restartExpectedAt)
    return at <= now + 60_000
        ? 'The Controller restarts to update any minute now.'
        : `The Controller restarts to update on ${homeTimeCopy(restartExpectedAt, timezone)}${inHomeTime}.`
}

function homeTimeCopy(instant: string, timeZone: string): string {
    return new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone,
    }).format(new Date(instant))
}

function localTimezone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
}

function sameTimezone(one: string, other: string): boolean {
    return currentTimezoneName(one) === currentTimezoneName(other)
}

export function homeTimezoneCopy(
    timezone: string,
    accessClient: AccessClientWord,
    local = localTimezone()
): string {
    return sameTimezone(timezone, local)
        ? `Times are in the Home timezone, ${timezone}.`
        : `Times are in the Home timezone, ${timezone}. This ${accessClient} is set to ${currentTimezoneName(local)}.`
}

const WHOLE_HOURS: readonly string[] = Array.from(
    { length: 24 },
    (_, hour) => `${String(hour).padStart(2, '0')}:00`
)

export function updateWindowOptions(
    selected: string
): { value: string; label: string }[] {
    return [...new Set([...WHOLE_HOURS, selected])]
        .sort()
        .map((value) => ({ value, label: clockTimeCopy(value) }))
}

export function clockTimeCopy(time: string): string {
    return new Intl.DateTimeFormat(undefined, {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC',
    }).format(new Date(`1970-01-01T${time}:00Z`))
}

export function updateWindowCopy({ start, end }: UpdateWindow): string {
    return `${clockTimeCopy(start)} to ${clockTimeCopy(end)}`
}

export const UPDATE_WINDOW_DETAIL =
    'The Controller may restart for an update between these times.'

const UPDATE_WINDOW_REFUSALS: Record<UpdateWindowErrorCode, string> = {
    owner_required: 'Only an Owner can change the Update window.',
    invalid_update_window_time: 'Pick a start and an end time.',
    update_window_too_short: 'The Update window must last at least 1 hour.',
}

export function updateWindowProblem({
    start,
    end,
}: UpdateWindow): string | null {
    return start === end ? UPDATE_WINDOW_REFUSALS.update_window_too_short : null
}

export function updateWindowRefusalCopy(error: unknown): string | null {
    return refusalCopy(error, UPDATE_WINDOW_REFUSALS)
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
    return refusalCopy(error, INSTALL_OS_RELEASE_REFUSALS)
}

function refusalCopy(
    error: unknown,
    refusals: Record<string, string>
): string | null {
    return error instanceof ApiError &&
        error.code !== undefined &&
        Object.hasOwn(refusals, error.code)
        ? (refusals[error.code] ?? null)
        : null
}
