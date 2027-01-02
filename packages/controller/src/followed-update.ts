import {
    type LanUpdateStatus,
    type OsUpdate,
    type OsUpdateResult,
    osUpdateStepSchema,
    type RunningOsUpdateStep,
    type StepProgress,
    type Update,
    type UpdateKind,
    type UpdateResult,
    type UpdateStatusResponse,
    type UpdateStep,
    updateKindSchema,
} from '@nemu/protocol'
import { z } from 'zod'

export type UpdateOwnerDetails = Pick<
    Update,
    'targetPlatformVersion' | 'previousPlatformVersion' | 'reason'
>

export type OsUpdateOwnerDetails = Pick<
    OsUpdate,
    'targetOsVersion' | 'previousOsVersion'
>

export type FollowedUpdate =
    | { phase: 'idle' }
    | {
          phase: 'updating'
          kind: UpdateKind
          steps: UpdateStep[]
          step: UpdateStep
          stepProgress: StepProgress
          ownerDetails?: UpdateOwnerDetails
      }
    | { phase: 'restarting'; kind: UpdateKind }
    | { phase: 'rollbackStuck' }
    | { phase: 'finished'; result: UpdateResult }
    | { phase: 'unreachable' }
    | {
          phase: 'osUpdating'
          step: RunningOsUpdateStep
          stepProgress: StepProgress
          ownerDetails?: OsUpdateOwnerDetails
          inBackground?: true
      }
    | {
          phase: 'osRestarting'
          lastStep: OsUpdate['step'] | null
          inBackground?: true
      }
    | { phase: 'osFinished'; result: OsUpdateResult; inBackground?: true }
    | { phase: 'osUnreachable'; inBackground?: true }

const seenReleaseUpdateSchema = z.object({
    kind: updateKindSchema,
    heardAt: z.number(),
    expectedUntil: z.number().optional(),
    platformVersion: z.string().optional(),
})

const seenOsUpdateSchema = z.object({
    kind: z.literal('osUpdate'),
    heardAt: z.number(),
    expectedUntil: z.number().optional(),
    startedAt: z.string().optional(),
    lastStep: osUpdateStepSchema.optional(),
    earlierResultAt: z.string().nullable().optional(),
    asked: z.literal(true).optional(),
})

export const lastSeenUpdateSchema = z.discriminatedUnion('kind', [
    seenReleaseUpdateSchema,
    seenOsUpdateSchema,
])
export type LastSeenUpdate = z.infer<typeof lastSeenUpdateSchema>

export type KnownBefore = {
    platformVersion?: string
    osResultAt?: string | null
}

export function knownFrom(status: UpdateStatusResponse): KnownBefore {
    return {
        platformVersion: status.platformVersion,
        osResultAt: status.os?.lastUpdateResult?.finishedAt ?? null,
    }
}

const MINUTE_MS = 60_000
const LISTEN_BEFORE_UNREACHABLE_MS = MINUTE_MS
const UPDATE_SILENCE_LIMIT_MINUTES = 45
const OS_TRIAL_GUARD_MINUTES = 10
const OS_HEALTH_GATE_LIMIT_MINUTES = 8
const OS_SILENCE_MARGIN_MINUTES = 12

export const UPDATE_SILENCE_LIMIT_MS = UPDATE_SILENCE_LIMIT_MINUTES * MINUTE_MS
export const OS_UPDATE_SILENCE_LIMIT_MS =
    (OS_TRIAL_GUARD_MINUTES +
        OS_HEALTH_GATE_LIMIT_MINUTES +
        OS_SILENCE_MARGIN_MINUTES) *
    MINUTE_MS

type Heard = {
    now: 'running'
    seen: LastSeenUpdate
    state: FollowedUpdate
}

export type CoreReading =
    | Heard
    | { now: 'awaitingStart' }
    | { now: 'readyToRestart'; seen: LastSeenUpdate }
    | { now: 'ended'; state: FollowedUpdate }
    | { now: 'notFollowed' }

export function expectedUpdate(
    kind: LastSeenUpdate['kind'],
    { platformVersion, osResultAt }: KnownBefore,
    heardAt: number,
    expectedUntil: number
): LastSeenUpdate {
    return kind === 'osUpdate'
        ? {
              kind,
              heardAt,
              expectedUntil,
              earlierResultAt: osResultAt,
              asked: true,
          }
        : { kind, heardAt, expectedUntil, platformVersion }
}

export function homeWorksDuring(step: OsUpdate['step'] | null): boolean {
    return step === 'downloading' || step === 'writing'
}

function backgroundFlag({
    asked,
    lastStep,
}: Pick<SeenOsUpdate, 'asked' | 'lastStep'>): { inBackground?: true } {
    return !asked && homeWorksDuring(lastStep ?? null)
        ? { inBackground: true }
        : {}
}

export function silentState(
    seen: LastSeenUpdate,
    now: number,
    listeningSince: number
): FollowedUpdate {
    const silentFor =
        now - listeningSince >= LISTEN_BEFORE_UNREACHABLE_MS
            ? now - seen.heardAt
            : 0
    if (seen.kind === 'osUpdate') {
        return silentFor >= OS_UPDATE_SILENCE_LIMIT_MS
            ? { phase: 'osUnreachable', ...backgroundFlag(seen) }
            : {
                  phase: 'osRestarting',
                  lastStep: seen.lastStep ?? null,
                  ...backgroundFlag(seen),
              }
    }
    return silentFor >= UPDATE_SILENCE_LIMIT_MS
        ? { phase: 'unreachable' }
        : { phase: 'restarting', kind: seen.kind }
}

export function readCore(
    status: UpdateStatusResponse,
    seen: LastSeenUpdate | null,
    heardAt: number
): CoreReading {
    const release = readReleaseUpdate(
        status,
        seen?.kind === 'osUpdate' ? null : seen,
        heardAt
    )
    const os = readOsUpdate(
        status,
        seen?.kind === 'osUpdate' ? seen : null,
        heardAt
    )
    const [followed, other] =
        seen?.kind === 'osUpdate' ? [os, release] : [release, os]
    const ended = followed.now === 'running' || followed.now === 'ended'
    return !ended && other.now === 'running' ? other : followed
}

export function afterSilence(
    seen: LastSeenUpdate,
    now: number
): LastSeenUpdate | null {
    if (!waitsForRestart(seen) || seen.expectedUntil === undefined) return seen
    return now < seen.expectedUntil
        ? { ...seen, expectedUntil: undefined }
        : null
}

function waitsForRestart(seen: LastSeenUpdate): boolean {
    return seen.kind === 'osUpdate' && seen.lastStep === 'readyToRestart'
}

export function readLan(
    lan: LanUpdateStatus | null,
    seen: LastSeenUpdate | null,
    fromCore: FollowedUpdate | null,
    known: KnownBefore,
    heardAt: number
): Heard | null {
    const heard = runningOnLan(lan, seen, fromCore, known, heardAt)
    if (!heard || !seen || waitsForRestart(seen)) return heard
    const sameFollowed =
        (seen.kind === 'osUpdate') === (heard.seen.kind === 'osUpdate')
    return sameFollowed ? heard : { ...heard, seen: { ...seen, heardAt } }
}

function runningOnLan(
    lan: LanUpdateStatus | null,
    seen: LastSeenUpdate | null,
    fromCore: FollowedUpdate | null,
    known: KnownBefore,
    heardAt: number
): Heard | null {
    if (lan?.updating) {
        return releaseUpdateFromLan(lan, seen, fromCore, known, heardAt)
    }
    if (!lan?.osUpdate) return null
    const earlier = seen?.kind === 'osUpdate' ? seen : null
    const { step, stepProgress } = lan.osUpdate
    return {
        now: 'running',
        seen: {
            kind: 'osUpdate',
            heardAt,
            lastStep: step,
            earlierResultAt: earlier
                ? earlier.earlierResultAt
                : known.osResultAt,
            ...(earlier?.asked && { asked: true }),
        },
        state: {
            phase: 'osUpdating',
            step,
            stepProgress,
            ...(fromCore?.phase === 'osUpdating' &&
                fromCore.ownerDetails && {
                    ownerDetails: fromCore.ownerDetails,
                }),
            ...backgroundFlag({ asked: earlier?.asked, lastStep: step }),
        },
    }
}

const UPDATE_STEPS: Record<UpdateKind, UpdateStep[]> = {
    install: ['preparing', 'installing', 'checkingHealth'],
    rollback: ['rollingBack', 'checkingHealth'],
}

function releaseUpdateFromLan(
    lan: Extract<LanUpdateStatus, { updating: true }>,
    seen: LastSeenUpdate | null,
    fromCore: FollowedUpdate | null,
    known: KnownBefore,
    heardAt: number
): Heard {
    const core =
        fromCore?.phase === 'updating' && fromCore.kind === lan.kind
            ? fromCore
            : null
    const earlier = seen?.kind === 'osUpdate' ? null : seen
    const steps = core?.steps ?? UPDATE_STEPS[lan.kind]
    return {
        now: 'running',
        seen: {
            kind: lan.kind,
            heardAt,
            platformVersion: earlier?.platformVersion ?? known.platformVersion,
        },
        state: {
            phase: 'updating',
            kind: lan.kind,
            steps: steps.includes(lan.step) ? steps : [...steps, lan.step],
            step: lan.step,
            stepProgress: lan.stepProgress,
            ...(core?.ownerDetails && { ownerDetails: core.ownerDetails }),
        },
    }
}

type SeenReleaseUpdate = Exclude<LastSeenUpdate, { kind: 'osUpdate' }>
type SeenOsUpdate = Extract<LastSeenUpdate, { kind: 'osUpdate' }>

function readReleaseUpdate(
    status: UpdateStatusResponse,
    seen: SeenReleaseUpdate | null,
    heardAt: number
): CoreReading {
    const running = (kind: UpdateKind, state: FollowedUpdate): Heard => ({
        now: 'running',
        seen: {
            kind,
            heardAt,
            platformVersion: seen?.platformVersion ?? status.platformVersion,
        },
        state,
    })
    const { update } = status
    if (update?.stuck) return running(update.kind, { phase: 'rollbackStuck' })
    if (update) {
        const ownerDetails = ownerDetailsOf(update)
        return running(update.kind, {
            phase: 'updating',
            kind: update.kind,
            steps: update.steps,
            step: update.step,
            stepProgress: update.stepProgress,
            ...(ownerDetails && { ownerDetails }),
        })
    }
    if (!seen) return { now: 'notFollowed' }
    if (status.rollbackStuck) {
        return running(seen.kind, { phase: 'rollbackStuck' })
    }
    if (status.maintenanceMode) {
        return running(seen.kind, { phase: 'restarting', kind: seen.kind })
    }
    const releaseChanged =
        seen.platformVersion !== undefined &&
        seen.platformVersion !== status.platformVersion
    if (seen.expectedUntil !== undefined && !releaseChanged) {
        return { now: 'awaitingStart' }
    }
    const result =
        status.lastUpdateResult ??
        (releaseChanged ? resultOfReleaseChange(seen, status) : null)
    return {
        now: 'ended',
        state: result ? { phase: 'finished', result } : { phase: 'idle' },
    }
}

function resultOfReleaseChange(
    seen: SeenReleaseUpdate,
    status: UpdateStatusResponse
): UpdateResult {
    return seen.kind === 'install'
        ? { outcome: 'installed', platformVersion: status.platformVersion }
        : { outcome: 'rolledBack' }
}

function readOsUpdate(
    { os }: UpdateStatusResponse,
    seen: SeenOsUpdate | null,
    heardAt: number
): CoreReading {
    const update = os?.update
    const result = os?.lastUpdateResult
    if (update && update.step !== 'readyToRestart') {
        const asked =
            seen?.asked === true &&
            (seen.startedAt ?? update.startedAt) === update.startedAt
        const ownerDetails = osOwnerDetailsOf(update)
        return {
            now: 'running',
            seen: {
                kind: 'osUpdate',
                heardAt,
                startedAt: update.startedAt,
                lastStep: update.step,
                earlierResultAt: result?.finishedAt ?? null,
                ...(asked && { asked }),
            },
            state: {
                phase: 'osUpdating',
                step: update.step,
                stepProgress: update.stepProgress,
                ...(ownerDetails && { ownerDetails }),
                ...backgroundFlag({
                    ...(asked && { asked }),
                    lastStep: update.step,
                }),
            },
        }
    }
    if (!seen) return { now: 'notFollowed' }
    if (result && isResultOf(seen, result, update !== undefined)) {
        return {
            now: 'ended',
            state: {
                phase: 'osFinished',
                result,
                ...(result.outcome === 'failed' && backgroundFlag(seen)),
            },
        }
    }
    if (seen.expectedUntil !== undefined) return { now: 'awaitingStart' }
    if (!update) return { now: 'ended', state: { phase: 'idle' } }
    return {
        now: 'readyToRestart',
        seen: {
            kind: 'osUpdate',
            heardAt,
            startedAt: update.startedAt,
            lastStep: update.step,
            earlierResultAt: result?.finishedAt ?? null,
        },
    }
}

function isResultOf(
    seen: SeenOsUpdate,
    result: OsUpdateResult,
    oneIsWaiting: boolean
): boolean {
    if (result.finishedAt === seen.earlierResultAt) return false
    if (seen.startedAt !== undefined) return result.startedAt === seen.startedAt
    const heardRunning = seen.expectedUntil === undefined
    return seen.earlierResultAt !== undefined || (heardRunning && !oneIsWaiting)
}

export function carriesOwnerDetails(state: FollowedUpdate): boolean {
    return (
        state.phase === 'updating' ||
        state.phase === 'finished' ||
        state.phase === 'osUpdating' ||
        state.phase === 'osFinished'
    )
}

export function withoutOwnerDetails(state: FollowedUpdate): FollowedUpdate {
    switch (state.phase) {
        case 'updating':
        case 'osUpdating': {
            const { ownerDetails: _ownerDetails, ...shown } = state
            return shown
        }
        case 'finished':
            return {
                phase: 'finished',
                result: { outcome: state.result.outcome },
            }
        case 'osFinished': {
            const { outcome, startedAt, finishedAt } = state.result
            return {
                ...state,
                result: { outcome, startedAt, finishedAt },
            }
        }
        default:
            return state
    }
}

function ownerDetailsOf(update: Update): UpdateOwnerDetails | undefined {
    const { targetPlatformVersion, previousPlatformVersion, reason } = update
    return present({ targetPlatformVersion, previousPlatformVersion, reason })
}

function osOwnerDetailsOf(update: OsUpdate): OsUpdateOwnerDetails | undefined {
    const { targetOsVersion, previousOsVersion } = update
    return present({ targetOsVersion, previousOsVersion })
}

function present<T extends object>(details: T): T | undefined {
    const known = Object.entries(details).filter(
        ([, value]) => value !== undefined
    )
    return known.length > 0 ? (Object.fromEntries(known) as T) : undefined
}
