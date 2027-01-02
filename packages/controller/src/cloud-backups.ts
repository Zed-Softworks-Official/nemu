import {
    ApiError,
    type CloudRestoreProgress,
    type Plan,
    type RestoreOutcome,
} from '@nemu/protocol'
import {
    LocalPairingError,
    type PairingStart,
    type RestoreKey,
    sealRestoreKey,
    verifyPairingStart,
} from '@nemu/protocol/relay-crypto'
import type { ConvexReactClient } from 'convex/react'
import type { FunctionReference } from 'convex/server'
import type { BackupKeyStore } from './backup-key.ts'
import type { ControllerConnection } from './connection.ts'
import {
    askHandshake,
    type FinishedRestore,
    HandshakeRefusal,
    type HomeRestoreResult,
    isNewFinishedRestore,
    type OpenHomeRestoreLink,
    refuseIfUnpaired,
    restoreKeyFields,
    signedRefusal,
    type WaitForOutcomeOptions,
    waitForHomeRestore,
    waitForOutcome,
} from './home-backups.ts'
import { pairingStartRefusal } from './local-pairing.ts'

export type CloudBackup = {
    backupId: string
    createdAt: number
    bytes: number
    platformVersion: string
    keyGeneration: number
}

export type HomeCloudBackups = {
    optedIn: boolean
    plan: Plan
    retention: number
    lapsedAt: number | null
    deleteAt: number | null
    usedBytes: number
    allowedBytes: number
    backups: CloudBackup[]
}

export type OwnedHomeCloudBackups = {
    controllerId: string
    name: string
    backups: CloudBackup[]
}

export type CloudBackupGrant = { url: string; expiresAt: number }

export type CloudBackupApi = {
    listForHome: FunctionReference<
        'query',
        'public',
        { controllerId: string },
        HomeCloudBackups
    >
    listMine: FunctionReference<
        'query',
        'public',
        Record<string, never>,
        OwnedHomeCloudBackups[]
    >
    downloadGrant: FunctionReference<
        'mutation',
        'public',
        { backupId: string; forControllerId?: string },
        CloudBackupGrant
    >
    remove: FunctionReference<'mutation', 'public', { backupId: string }, null>
}

export type CloudBackupConvex = Pick<ConvexReactClient, 'query' | 'mutation'>

type CloudSource = {
    convex: CloudBackupConvex
    api: CloudBackupApi
    backupId: string
}

export async function cloudBackupKeyFor(
    backup: { controllerId: string; keyGeneration: number },
    store: BackupKeyStore
): Promise<RestoreKey | null> {
    const key = await store.load(backup.controllerId)
    if (!key || key.generation !== backup.keyGeneration) return null
    return { backupKey: key.privateKey }
}

class DownloadRefusal extends ApiError {}

function refusedDownload(progress: CloudRestoreProgress | null): void {
    if (progress?.state === 'failed') {
        throw new DownloadRefusal(progress.code, progress.message)
    }
}

const cloudRefusal = (error: unknown) =>
    signedRefusal(error) || error instanceof DownloadRefusal

export type RestoreCloudBackupInput = CloudSource &
    WaitForOutcomeOptions & {
        key?: RestoreKey | null
        previousControllerRetired?: boolean
        onStarted?: () => void
    }

export async function restoreCloudBackup(
    connection: ControllerConnection,
    input: RestoreCloudBackupInput
): Promise<FinishedRestore> {
    const previous = await connection.getRestoreOutcome()
    const { mode, controllerId } = connection.getStatus()
    if (mode !== 'lan' || !controllerId) {
        throw new ApiError(
            'unsupported_action',
            'Restoring a Cloud backup is not available over Relay. It needs the Home network.'
        )
    }
    const grant = await input.convex.mutation(input.api.downloadGrant, {
        backupId: input.backupId,
        forControllerId: controllerId,
    })
    refusedDownload(
        await connection.restoreCloudBackup({
            confirm: true,
            downloadUrl: grant.url,
            ...(input.previousControllerRetired
                ? { previousControllerRetired: true }
                : {}),
            ...restoreKeyFields(input.key),
        })
    )
    input.onStarted?.()
    return await waitForOutcome(
        async () => {
            refuseIfUnpaired(connection)
            refusedDownload(await connection.getCloudRestoreProgress())
            return await connection.getRestoreOutcome()
        },
        (outcome): outcome is FinishedRestore =>
            isNewFinishedRestore(outcome, previous),
        { ...input, reconnect: () => connection.reprobe() },
        cloudRefusal
    )
}

export type RestoreHomeFromCloudInput = CloudSource &
    WaitForOutcomeOptions & {
        controllerId: string
        homeControllerId: string
        openLink: OpenHomeRestoreLink
        key: RestoreKey | null
        previousControllerRetired: true
        onStarted?: () => void
    }

export async function restoreHomeFromCloudBackup(
    input: RestoreHomeFromCloudInput
): Promise<HomeRestoreResult> {
    const link = await input.openLink(input.controllerId, input.signal)
    let previous: RestoreOutcome | null
    try {
        previous = (
            await askHandshake(
                link,
                { type: 'getHomeRestoreOutcome' },
                'restoreOutcome'
            )
        ).restore
        const started = await askHandshake(
            link,
            { type: 'startPairing' },
            'signedPairingStart'
        )
        const { type: _, ...signed } = started
        let start: PairingStart
        try {
            start = verifyPairingStart(signed, {
                controllerId: input.controllerId,
            })
        } catch (error) {
            if (error instanceof LocalPairingError) {
                throw pairingStartRefusal(error)
            }
            throw error
        }
        const grant = await input.convex.mutation(input.api.downloadGrant, {
            backupId: input.backupId,
            forControllerId: input.controllerId,
        })
        const { progress } = await askHandshake(
            link,
            {
                type: 'beginHomeCloudRestore',
                runId: start.runId,
                previousControllerRetired: input.previousControllerRetired,
                downloadUrl: grant.url,
                ...(input.key
                    ? { sealedKey: sealRestoreKey(start, input.key) }
                    : {}),
            },
            'cloudRestoreProgress'
        )
        refusedDownload(progress)
    } finally {
        link.close()
    }
    input.onStarted?.()
    return await waitForHomeRestore(
        input,
        input.homeControllerId,
        previous,
        async (link) => {
            refusedDownload(
                (
                    await askHandshake(
                        link,
                        { type: 'getHomeCloudRestoreProgress' },
                        'cloudRestoreProgress'
                    )
                ).progress
            )
            return (
                await askHandshake(
                    link,
                    { type: 'getHomeRestoreOutcome' },
                    'restoreOutcome'
                )
            ).restore
        },
        (error) =>
            error instanceof HandshakeRefusal ||
            error instanceof DownloadRefusal
    )
}
