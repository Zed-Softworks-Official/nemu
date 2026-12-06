/**
 * Cloud backup on an Access Client (NEM-462, ADR-0049, ADR-0050). Core
 * uploads a nightly Home backup to Convex for a Home whose best Owner Plan
 * is Supporter or Whale; its settings and Back up now are requests on
 * `ControllerConnection`. This module lists the Cloud backups Convex keeps
 * and restores one: Convex grants a Controller a one-time download, Core
 * downloads the sealed archive itself, and the key that opens it goes to
 * Core only, never through Convex.
 */
import {
    ApiError,
    type CloudRestoreProgress,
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
    refuseIfUnpaired,
    restoreKeyFields,
    signedRefusal,
    type WaitForOutcomeOptions,
    waitForOutcome,
} from './home-backups.ts'
import { pairingStartRefusal } from './local-pairing.ts'
import type { LocalLink } from './transports/local-link.ts'

/** A Cloud backup, as Convex shows it to the Home's Owners. */
export type CloudBackup = {
    backupId: string
    /** When Core took it, in ms. */
    createdAt: number
    bytes: number
    /** The Release it was taken on. */
    platformVersion: string
    /** The Backup key generation it is encrypted to. */
    keyGeneration: number
}

/** A Home's Cloud backups and setting (`cloudBackups:listForHome`). */
export type HomeCloudBackups = {
    optedIn: boolean
    plan: 'community' | 'supporter' | 'whale'
    retention: number
    lapsedAt: number | null
    deleteAt: number | null
    backups: CloudBackup[]
}

/** A Home the caller owns that has Cloud backups (`cloudBackups:listMine`). */
export type OwnedHomeCloudBackups = {
    controllerId: string
    name: string
    backups: CloudBackup[]
}

export type CloudBackupGrant = { url: string; expiresAt: number }

/** The Convex functions behind Cloud backup, from `@nemu/cloud`'s `api`. */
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
    /**
     * A one-time download link, valid ten minutes. With `forControllerId`
     * only that Controller can redeem it; without, the Owner downloads the
     * sealed archive in a browser.
     */
    downloadGrant: FunctionReference<
        'mutation',
        'public',
        { backupId: string; forControllerId?: string },
        CloudBackupGrant
    >
    remove: FunctionReference<'mutation', 'public', { backupId: string }, null>
}

/** The part of a Convex client Cloud backup uses. */
export type CloudBackupConvex = Pick<ConvexReactClient, 'query' | 'mutation'>

type CloudSource = {
    convex: CloudBackupConvex
    api: CloudBackupApi
    backupId: string
}

/**
 * The Backup key this Access Client keeps that opens a Cloud backup of
 * `controllerId`'s Home, or null: then restoring onto new hardware needs
 * the Recovery Key.
 */
export async function cloudBackupKeyFor(
    backup: { controllerId: string; keyGeneration: number },
    store: BackupKeyStore
): Promise<RestoreKey | null> {
    const key = await store.load(backup.controllerId)
    if (!key || key.generation !== backup.keyGeneration) return null
    return { backupKey: key.privateKey }
}

/** A Cloud backup restore Core gave up on before the Archiver had it. */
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
        /**
         * The key that opens the backup, when this Controller doesn't hold
         * it: see `cloudBackupKeyFor`, or the Recovery Key the Owner typed.
         */
        key?: RestoreKey | null
        /**
         * The Owner confirmed the Controller the backup came from is
         * retired: needed for a Cloud backup of another Home's Controller,
         * or Core refuses the restore (`needsRetirementConfirmation`).
         */
        previousControllerRetired?: boolean
        /** Called once Core is downloading the backup. */
        onStarted?: () => void
    }

/**
 * Restores a Cloud backup onto the Home's Controller, replacing the Home.
 * Call it only after the Owner confirms. Owners only, on a Local link.
 * Resolves with how the restore ended, read once Core is back. Throws when
 * Core refuses, or gives up downloading, before the restore starts.
 */
export async function restoreCloudBackup(
    connection: ControllerConnection,
    input: RestoreCloudBackupInput
): Promise<FinishedRestore> {
    const previous = await connection.getRestoreOutcome()
    // Off a Local link Core refuses it: don't ask Convex for a grant.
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
        // Core restarts once the Archiver has the backup.
        { ...input, reconnect: () => connection.reprobe() },
        cloudRefusal
    )
}

export type RestoreHomeFromCloudInput = CloudSource &
    WaitForOutcomeOptions & {
        /** The unclaimed Controller, as discovery found it. */
        controllerId: string
        /**
         * Opens a Local link to it. Core restarts during the restore, which
         * closes the link, so the outcome is read on a new one.
         */
        openLink: (signal?: AbortSignal) => Promise<LocalLink>
        /**
         * The key that opens the backup: see `cloudBackupKeyFor`, or the
         * Recovery Key the Owner typed. It is sealed to the Controller's
         * signed start.
         */
        key: RestoreKey | null
        /**
         * The Owner confirmed that the Controller the backup came from is
         * retired, turned off for good: the restored one takes over its
         * Home and identity (NEM-147). Ask before calling.
         */
        previousControllerRetired: true
        onStarted?: () => void
    }

/**
 * Restore a Home from a Cloud backup: restores it onto an unclaimed
 * Controller whose Claim window is open, instead of claiming it. Convex
 * grants that Controller the download only once its signed start verifies
 * against `controllerId`, and the key is sealed to that start.
 */
export async function restoreHomeFromCloudBackup(
    input: RestoreHomeFromCloudInput
): Promise<HomeRestoreResult> {
    const link = await input.openLink(input.signal)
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
    return await waitForOutcome(
        async (): Promise<HomeRestoreResult | null> => {
            const next = await input.openLink(input.signal)
            try {
                refusedDownload(
                    (
                        await askHandshake(
                            next,
                            { type: 'getHomeCloudRestoreProgress' },
                            'cloudRestoreProgress'
                        )
                    ).progress
                )
                const { restore } = await askHandshake(
                    next,
                    { type: 'getHomeRestoreOutcome' },
                    'restoreOutcome'
                )
                if (!isNewFinishedRestore(restore, previous)) return null
                return restore.state === 'failed'
                    ? restore
                    : { state: 'restored' }
            } catch (error) {
                // The Controller has its Home back.
                if (
                    error instanceof HandshakeRefusal &&
                    error.code === 'home_claimed'
                ) {
                    return { state: 'restored' }
                }
                throw error
            } finally {
                next.close()
            }
        },
        (result): result is HomeRestoreResult => result !== null,
        input,
        (error) =>
            error instanceof HandshakeRefusal ||
            error instanceof DownloadRefusal
    )
}
