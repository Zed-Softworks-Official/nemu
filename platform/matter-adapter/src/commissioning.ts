import type {
    CommissioningFailureReason,
    CommissioningStep,
} from '@nemu/protocol'
import type { NodeId } from './attributes.ts'
import type { Log } from './log.ts'
import {
    decodePairingCode,
    type MatterSession,
    type WifiCredentials,
} from './matter/session.ts'

export type ProgressStage =
    | 'looking'
    | 'connecting'
    | 'wifi'
    | 'joining'
    | 'setting_up'
    | 'connected'

export type Progress = (stage: ProgressStage, message: string) => Promise<void>

export function stepOf(stage: ProgressStage): CommissioningStep | undefined {
    switch (stage) {
        case 'looking':
            return 'discovering'
        case 'connecting':
            return 'connecting'
        case 'wifi':
            return 'configuring_network'
        case 'joining':
            return 'joining_network'
        case 'setting_up':
            return 'setting_up'
        case 'connected':
            return undefined
    }
}

export interface FailedStep {
    step: CommissioningStep
    reason: CommissioningFailureReason
}

export class CommissionFailure extends Error {
    constructor(
        message: string,
        readonly failed: FailedStep
    ) {
        super(message)
        this.name = 'CommissionFailure'
    }
}

export interface CommissionAttempt {
    code: string
    wifi?: WifiCredentials
    signal: AbortSignal
}

export const CANCELLED = 'pairing was cancelled'

export async function commissionDevice(
    session: MatterSession,
    attempt: CommissionAttempt,
    progress: Progress,
    log: Log
): Promise<NodeId> {
    const { code, wifi, signal } = attempt
    const hide = (text: string) => redact(text, attempt)
    if (signal.aborted) throw new Error(CANCELLED)
    await progress('connecting', 'Connecting securely')
    const beforeCall: CommissioningStep = 'connecting'

    let bleFailure: FailedStep | undefined
    if (wifi) {
        if (session.bleAvailable()) {
            log.info('commissioning over BLE with home Wi-Fi')
            await progress('wifi', 'Sending your Wi-Fi details')
            try {
                const nodeId = await session.commission({
                    code,
                    wifi,
                    signal,
                })
                await progress('joining', 'Joining your home')
                return nodeId
            } catch (error) {
                if (signal.aborted) throw new Error(CANCELLED)
                const raw = hide(messageOf(error))
                const found = classifyCommissionError(raw)
                if (found?.kind === 'attestation')
                    throw new CommissionFailure(
                        NOT_VERIFIED,
                        failedStep(found, beforeCall, true)
                    )
                if (found) bleFailure = failedStep(found, beforeCall, true)
                log.info(`BLE commission failed; trying on-network: ${raw}`)
            }
        } else {
            log.info('BLE is unavailable on this host; trying on-network')
        }
    }

    if (signal.aborted) throw new Error(CANCELLED)
    let networkFailure: FailedStep | undefined
    try {
        const nodeId = await session.commission({ code, signal })
        await progress('joining', 'Joining your home')
        return nodeId
    } catch (error) {
        if (signal.aborted) throw new Error(CANCELLED)
        const raw = hide(messageOf(error))
        log.info(`on-network commission failed: ${raw}`)
        const found = classifyCommissionError(raw)
        if (found?.kind === 'attestation')
            throw new CommissionFailure(
                NOT_VERIFIED,
                failedStep(found, beforeCall, false)
            )
        if (found) networkFailure = failedStep(found, beforeCall, false)
    }

    throw new CommissionFailure(
        wifi
            ? 'Put the device back in pairing mode and keep it near the controller.'
            : 'Put the device back in pairing mode and try again. If it is new, enter your 2.4 GHz home Wi-Fi.',
        bleFailure ??
            networkFailure ?? { step: beforeCall, reason: 'unreachable' }
    )
}

export interface CommissionErrorClass {
    kind:
        | 'attestation'
        | 'network_rejected'
        | 'operational_session'
        | 'pase_session'
        | 'timeout'
        | 'not_discovered'
    step: CommissioningStep | undefined
    reason: CommissioningFailureReason
}

const NOT_VERIFIED =
    'This device could not be verified. Check that Nemu has Matter trust roots installed.'

const ERROR_RULES: readonly (CommissionErrorClass & {
    match: readonly string[]
})[] = [
    {
        kind: 'attestation',
        match: ['attest', 'paa', 'dac'],
        step: 'verifying',
        reason: 'not_verified',
    },
    {
        kind: 'network_rejected',
        match: ['wifi', 'wi-fi', 'ssid', 'associat', 'network commissioning'],
        step: 'configuring_network',
        reason: 'network_rejected',
    },
    {
        kind: 'operational_session',
        match: ['case session', 'operational', 'sigma'],
        step: 'joining_network',
        reason: 'unreachable',
    },
    {
        kind: 'pase_session',
        match: ['pase', 'btp handshake', 'session establishment'],
        step: 'connecting',
        reason: 'unreachable',
    },
    {
        kind: 'timeout',
        match: ['timeout', 'timed out'],
        step: undefined,
        reason: 'timed_out',
    },
    {
        kind: 'not_discovered',
        match: ['not discovered', 'no device', 'not found', 'discovery'],
        step: 'discovering',
        reason: 'unreachable',
    },
]

export function classifyCommissionError(
    raw: string
): CommissionErrorClass | undefined {
    const lower = raw.toLowerCase()
    const rule = ERROR_RULES.find((candidate) =>
        candidate.match.some((needle) => lower.includes(needle))
    )
    if (!rule) return undefined
    const { match: _match, ...found } = rule
    return found
}

function failedStep(
    found: CommissionErrorClass,
    beforeCall: CommissioningStep,
    sendsWifi: boolean
): FailedStep {
    if (found.step === 'configuring_network' && !sendsWifi)
        return { step: beforeCall, reason: 'unreachable' }
    return { step: found.step ?? beforeCall, reason: found.reason }
}

export function redact(
    text: string,
    secrets: { code: string; wifi?: WifiCredentials }
): string {
    const hidden = [
        secrets.code.trim(),
        secrets.code.replace(/[\s-]/g, ''),
        passcodeOf(secrets.code),
        secrets.wifi?.password ?? '',
    ]
        .filter((secret) => secret.length > 0)
        .sort((a, b) => b.length - a.length)
    let out = text
    for (const secret of hidden) out = out.split(secret).join('***')
    return out
}

function passcodeOf(code: string): string {
    try {
        return String(decodePairingCode(code).passcode)
    } catch {
        return ''
    }
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
