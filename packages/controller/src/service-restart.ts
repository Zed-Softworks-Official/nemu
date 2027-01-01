import {
    ApiError,
    type ServiceReport,
    type ServiceRestart,
    serviceRestartErrorCode,
} from '@nemu/protocol'

import { formatReadingAge, serviceLabel } from './system.ts'

export const RESTART_RESTARTER_COMMAND = 'sudo systemctl restart nemu-restarter'

export function offersServiceRestart(
    { restartable, latestRestart }: ServiceReport,
    { isOwner, stale }: { isOwner: boolean; stale: boolean }
): boolean {
    return (
        isOwner && !stale && restartable && latestRestart?.outcome !== 'running'
    )
}

const RESTART_EFFECTS: Record<string, string> = {
    mqttBroker: 'Devices stay unavailable until it’s back.',
    valkey: 'Nemu may load more slowly until it’s back.',
    zigbee: 'Zigbee Devices stay unavailable until it’s back.',
    matter: 'Matter Devices stay unavailable until it’s back.',
    updater: 'This Home can’t check for or install Releases until it’s back.',
    logReader: 'Service logs can’t be read until it’s back.',
    archiver: 'Home backups and restores can’t run until it’s back.',
}

export type ServiceRestartConfirmation = {
    title: string
    body: string
    action: string
}

export function serviceRestartConfirmation(
    service: string
): ServiceRestartConfirmation {
    return {
        title: `Restart ${serviceLabel(service)}?`,
        body:
            RESTART_EFFECTS[service] ?? 'It stays unavailable until it’s back.',
        action: 'Restart',
    }
}

export type ServiceRestartNote = {
    kind: ServiceRestart['outcome'] | 'gaveUp'
    text: string
    detail: string
    unsolved: boolean
}

const NOTE_TEXT: Record<ServiceRestartNote['kind'], string> = {
    running: 'Restarting…',
    worked: 'Restart worked',
    failed: 'Restart didn’t help',
    gaveUp: 'Automatic restarts stopped after 3 tries',
}

const TRIGGER_LABEL: Record<ServiceRestart['trigger'], string> = {
    owner: 'By an Owner',
    automatic: 'Automatic',
}

export function serviceRestartNote(
    { latestRestart, gaveUp, status }: ServiceReport,
    now: number
): ServiceRestartNote | null {
    if (latestRestart === null) return null
    const { trigger, startedAt, outcome } = latestRestart
    const kind = gaveUp && outcome !== 'running' ? 'gaveUp' : outcome
    return {
        kind,
        text: NOTE_TEXT[kind],
        detail: `${TRIGGER_LABEL[trigger]}, ${formatReadingAge(Date.parse(startedAt), now)}`,
        unsolved: status === 'down' && (kind === 'failed' || kind === 'gaveUp'),
    }
}

export type ServiceRestartRefusal = {
    message: string
    command: string | null
}

const REFUSAL_MESSAGES: Record<string, string> = {
    [serviceRestartErrorCode.ownerRequired]:
        'Only an Owner can restart a service.',
    [serviceRestartErrorCode.serviceNotRestartable]:
        'This service can’t be restarted from Nemu.',
    [serviceRestartErrorCode.serviceNotDown]: 'This service isn’t down.',
    [serviceRestartErrorCode.restarterUnavailable]:
        'The Restarter isn’t available. Restart it on the Controller, then try again.',
    [serviceRestartErrorCode.updateRunning]:
        'An Update is running. Try again after it.',
    [serviceRestartErrorCode.osUpdateRunning]:
        'An OS update is running. Try again after it.',
    [serviceRestartErrorCode.backupRunning]:
        'A Home backup is running. Try again after it.',
    [serviceRestartErrorCode.restoreRunning]:
        'A Home restore is running. Try again after it.',
    [serviceRestartErrorCode.maintenance]:
        'The Home is in Maintenance mode. Try again after it.',
    [serviceRestartErrorCode.restartRunning]:
        'Another service is being restarted. Try again after it.',
    [serviceRestartErrorCode.restartFailed]:
        'The Restarter couldn’t start the restart. Its Service log says why.',
}

export function serviceRestartRefusal(error: unknown): ServiceRestartRefusal {
    const code = error instanceof ApiError ? error.code : ''
    return {
        message:
            REFUSAL_MESSAGES[code] ??
            'Nemu couldn’t ask for the restart. Try again.',
        command:
            code === serviceRestartErrorCode.restarterUnavailable
                ? RESTART_RESTARTER_COMMAND
                : null,
    }
}
