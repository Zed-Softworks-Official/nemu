import {
    type CommandResult,
    MAINTENANCE_ERROR_CODE,
    NOT_CONNECTED_ERROR_CODE,
    NOT_PAIRED_ERROR_CODE,
    RELAY_DISCONNECTED_ERROR_CODE,
    RELAY_PLAN_REQUIRED_ERROR_CODE,
} from '@nemu/protocol'
import { type AccessClientWord, REMOTE_ACCESS_NEEDS_PLAN } from './copy.ts'

export type CommandFinalFailure = 'rejected' | 'failed' | 'unconfirmed'

export type CommandAnswer =
    | { phase: 'pending' }
    | { phase: 'confirmed' }
    | { phase: CommandFinalFailure; message: string }

export type CommandProgress =
    | { phase: 'sending' | 'pending' | 'confirmed' }
    | { phase: CommandFinalFailure; message: string }

type Message = (accessClient: AccessClientWord) => string

const REJECTED_MESSAGES: Record<string, Message> = {
    unavailable: () =>
        'The Device is unavailable, so the Controller did not send this.',
    device_not_found: () => 'The Controller no longer has this Device.',
    [MAINTENANCE_ERROR_CODE]: () =>
        'The Home is being updated, so the Controller did not send this.',
    unauthorized: (accessClient) =>
        `This ${accessClient} is no longer allowed to control this Home.`,
    forbidden: (accessClient) =>
        `This ${accessClient} is not allowed to control this Device.`,
}
const REJECTED_DEFAULT =
    'The Controller refused this Command and did not send it.'

const FAILED_MESSAGES: Record<string, Message> = {
    dispatch_expired: () => 'The Controller could not send this in time.',
    mqtt_error: () => 'The Controller could not reach the Device’s network.',
    [RELAY_DISCONNECTED_ERROR_CODE]: (accessClient) =>
        `This ${accessClient} lost the Relay, so this was not sent.`,
    [RELAY_PLAN_REQUIRED_ERROR_CODE]: () =>
        `${REMOTE_ACCESS_NEEDS_PLAN}, so this was not sent.`,
    [NOT_CONNECTED_ERROR_CODE]: (accessClient) =>
        `This ${accessClient} is not connected to the Home, so this was not sent.`,
    [NOT_PAIRED_ERROR_CODE]: (accessClient) =>
        `This ${accessClient} is not paired with this Home, so this was not sent.`,
}
const FAILED_DEFAULT = 'The Device or its network reported an error.'

export const UNCONFIRMED_MESSAGE =
    'The Device did not report the change in time. Check it before trying again.'
export const CONNECTION_LOST_MESSAGE =
    'The connection dropped before the Controller answered, so this may or may not have happened.'

const UNKNOWN_FATE_CODES = new Set([
    'network_error',
    'timeout',
    'http_error',
    'unknown',
])

const REJECTED_CODES = new Set([
    ...Object.keys(REJECTED_MESSAGES),
    'invalid_command',
])

function messageFor(
    messages: Record<string, Message>,
    code: string | undefined,
    accessClient: AccessClientWord,
    otherwise: string
): string {
    return (code && messages[code]?.(accessClient)) || otherwise
}

function rejected(
    code: string | undefined,
    accessClient: AccessClientWord
): CommandAnswer {
    return {
        phase: 'rejected',
        message: messageFor(
            REJECTED_MESSAGES,
            code,
            accessClient,
            REJECTED_DEFAULT
        ),
    }
}

function failed(
    code: string | undefined,
    accessClient: AccessClientWord
): CommandAnswer {
    return {
        phase: 'failed',
        message: messageFor(
            FAILED_MESSAGES,
            code,
            accessClient,
            FAILED_DEFAULT
        ),
    }
}

function fromCode(
    code: string | undefined,
    accessClient: AccessClientWord
): CommandAnswer {
    if (code === 'unconfirmed') {
        return { phase: 'unconfirmed', message: UNCONFIRMED_MESSAGE }
    }
    return code !== undefined && REJECTED_CODES.has(code)
        ? rejected(code, accessClient)
        : failed(code, accessClient)
}

export function answerFromResult(
    result: CommandResult,
    accessClient: AccessClientWord
): CommandAnswer {
    const code = result.error?.code
    switch (result.outcome) {
        case 'confirmed':
            return { phase: 'confirmed' }
        case 'rejected':
            return rejected(code, accessClient)
        case 'failed':
            return failed(code, accessClient)
        case 'unconfirmed':
            return { phase: 'unconfirmed', message: UNCONFIRMED_MESSAGE }
    }
    return result.ok ? { phase: 'pending' } : fromCode(code, accessClient)
}

export function answerFromError(
    error: unknown,
    accessClient: AccessClientWord
): CommandAnswer {
    const code =
        typeof error === 'object' && error !== null && 'code' in error
            ? error.code
            : undefined
    if (typeof code === 'string' && !UNKNOWN_FATE_CODES.has(code)) {
        return fromCode(code, accessClient)
    }
    return { phase: 'unconfirmed', message: CONNECTION_LOST_MESSAGE }
}

export const COMMAND_OUTCOME_LABEL: Record<
    'confirmed' | CommandFinalFailure,
    string
> = {
    confirmed: 'Confirmed',
    rejected: 'Rejected',
    failed: 'Failed',
    unconfirmed: 'Not confirmed',
}

export type CommandStatus =
    | { kind: 'line'; text: string }
    | {
          kind: 'notice'
          title: string
          description: string
          tone: 'warning' | 'destructive'
      }

export function commandStatus(
    command: CommandProgress,
    desired: string
): CommandStatus {
    switch (command.phase) {
        case 'sending':
            return { kind: 'line', text: `Sending ${desired}…` }
        case 'pending':
            return {
                kind: 'line',
                text: `Accepted. Waiting for the Device to report ${desired}…`,
            }
        case 'confirmed':
            return {
                kind: 'line',
                text: `${COMMAND_OUTCOME_LABEL.confirmed}: ${desired}`,
            }
        default:
            return {
                kind: 'notice',
                title: `${COMMAND_OUTCOME_LABEL[command.phase]}: ${desired}`,
                description: command.message,
                tone:
                    command.phase === 'unconfirmed' ? 'warning' : 'destructive',
            }
    }
}
