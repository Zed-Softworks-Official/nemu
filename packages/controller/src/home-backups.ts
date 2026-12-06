/**
 * Home backups on an Access Client (NEM-146, ADR-0049, ADR-0050): an Owner
 * saves the whole Home as a file, lists and deletes the records Core keeps
 * of those files, restores a file onto the Home's Controller, and restores
 * a Home onto an unclaimed Controller. Files move in pieces over a Local
 * link and never go through Convex; neither does the key that opens them.
 *
 * A restore stops Core, so the last piece may get no answer. Each restore
 * reads the outcome Core held before it, then waits for a different one
 * once Core is back.
 */
import {
    ApiError,
    BACKUP_NEWER_RELEASE_ERROR_CODE,
    type LocalBackupRecord,
    RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE,
    type RestoreOutcome,
} from '@nemu/protocol'
import {
    b64urlDecode,
    b64urlEncode,
    LocalPairingError,
    type PairingStart,
    type RestoreKey,
    sealRestoreKey,
    verifyPairingStart,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import { SignedRefusal } from './access-client-keys.ts'
import type { BackupKeyStore } from './backup-key.ts'
import type { ControllerConnection } from './connection.ts'
import { pairingStartRefusal } from './local-pairing.ts'
import type { LocalLink } from './transports/local-link.ts'

export type { RestoreKey }

/** What a backup file's clear header says about it. */
export type BackupFileHeader = {
    controllerId: string
    keyGeneration: number
    /** The Backup public key of that generation, 32 bytes. */
    publicKey: Uint8Array
    /** The Release the backup was taken on. */
    platformVersion: string
    /** Unix seconds. */
    createdAt: number
}

// The format as platform/backup-format writes it; the vectors in
// packages/protocol/testdata/home-backup keep the two readers in step.
const MAGIC = 'NEMUHOME'
const FORMAT_VERSION = 1
const MAX_HEADER_BYTES = 1024 * 1024

/** Standard base64, as the Archiver writes the header's keys. */
function base64Decode(text: string): Uint8Array | null {
    return b64urlDecode(
        text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    )
}

/**
 * Reads a backup file's clear header: which Controller and Backup key
 * generation it belongs to, and the Release it was taken on. Null when the
 * file is not a Home backup.
 */
export function readBackupHeader(file: Uint8Array): BackupFileHeader | null {
    if (file.length < MAGIC.length + 4) return null
    const magic = new TextDecoder().decode(file.subarray(0, MAGIC.length))
    if (magic !== MAGIC) return null
    const length = new DataView(
        file.buffer,
        file.byteOffset + MAGIC.length,
        4
    ).getUint32(0)
    const start = MAGIC.length + 4
    if (length > MAX_HEADER_BYTES || start + length > file.length) return null
    let header: Record<string, unknown>
    try {
        header = JSON.parse(
            new TextDecoder().decode(file.subarray(start, start + length))
        )
    } catch {
        return null
    }
    const release = header.release as { platformVersion?: unknown } | undefined
    const key = (text: unknown) =>
        typeof text === 'string' ? base64Decode(text) : null
    const publicKey = key(header.publicKey)
    if (
        header.formatVersion !== FORMAT_VERSION ||
        key(header.identityKey)?.length !== 32 ||
        typeof header.controllerId !== 'string' ||
        typeof header.keyGeneration !== 'number' ||
        typeof header.createdAt !== 'number' ||
        typeof release?.platformVersion !== 'string' ||
        publicKey?.length !== 32
    ) {
        return null
    }
    return {
        controllerId: header.controllerId,
        keyGeneration: header.keyGeneration,
        publicKey,
        platformVersion: release.platformVersion,
        createdAt: header.createdAt,
    }
}

/**
 * The Backup key this Access Client keeps that opens `file`, or null: it
 * must be the file's Home's, of the file's generation. Without one, a
 * restore onto new hardware needs the Recovery Key.
 */
export async function backupKeyFor(
    file: Uint8Array,
    store: BackupKeyStore
): Promise<RestoreKey | null> {
    const header = readBackupHeader(file)
    if (!header) return null
    const key = await store.load(header.controllerId)
    if (
        !key ||
        key.generation !== header.keyGeneration ||
        b64urlEncode(x25519PublicKey(key.privateKey)) !==
            b64urlEncode(header.publicKey)
    ) {
        return null
    }
    return { backupKey: key.privateKey }
}

/**
 * Whether `file` is a backup of a Controller other than `controllerId`.
 * Restoring it moves that Controller's Home here (NEM-147), so first ask
 * the Owner to turn that Controller off for good and confirm it is retired,
 * then restore with `previousControllerRetired`.
 */
export function isAnotherControllersBackup(
    file: Uint8Array,
    controllerId: string
): boolean {
    const header = readBackupHeader(file)
    return header !== null && header.controllerId !== controllerId
}

/**
 * Whether a restore was refused because the Owner hasn't confirmed the
 * Controller the backup came from is retired.
 */
export function needsRetirementConfirmation(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE
    )
}

/**
 * Why Core refused a restore for want of a key that opens the backup:
 * `wrong` when it doesn't hold the backup's key and the key given (if any)
 * didn't open it, `invalid` when the text given isn't a Recovery Key. Null
 * for any other refusal. The one list of these codes for every restore.
 */
export function restoreKeyRefusal(code: string): 'wrong' | 'invalid' | null {
    switch (code) {
        case 'backup_key_required':
        case 'wrong_backup_key':
        case 'wrong_recovery_key':
            return 'wrong'
        case 'invalid_recovery_key':
            return 'invalid'
        default:
            return null
    }
}

/**
 * Whether a restore was refused because Core doesn't hold the key the
 * backup was made under, and the key given (if any) didn't open it: ask for
 * the Recovery Key from then, or restore from an Owner device that holds it.
 */
export function needsRestoreKey(error: unknown): boolean {
    return error instanceof ApiError && restoreKeyRefusal(error.code) !== null
}

/**
 * The newer Release a restore was refused for, to offer to install it and
 * then try again; null for any other error.
 */
export function newerReleaseToInstall(error: unknown): string | null {
    if (
        !(error instanceof ApiError) ||
        error.code !== BACKUP_NEWER_RELEASE_ERROR_CODE
    ) {
        return null
    }
    const details = error.details as { platformVersion?: unknown } | undefined
    return typeof details?.platformVersion === 'string'
        ? details.platformVersion
        : null
}

/** How much of a file has moved. */
export type BackupTransferProgress = { bytes: number; total: number | null }

export type SavedLocalBackup = {
    /** The backup file, for the Owner to keep. */
    file: Uint8Array
    /** The record Core kept of it. */
    backup: LocalBackupRecord
}

/**
 * Saves the Home as a backup file on this device: Core takes a Home
 * backup and this client pulls it in pieces. Owners only, on a Local link.
 */
export async function saveLocalBackup(
    connection: ControllerConnection,
    options: { onProgress?: (progress: BackupTransferProgress) => void } = {}
): Promise<SavedLocalBackup> {
    const { downloadId } = await connection.saveLocalBackup()
    const pieces: Uint8Array[] = []
    let offset = 0
    for (;;) {
        const piece = await connection.readLocalBackup(downloadId, offset)
        const data = b64urlDecode(piece.data)
        if (!data || piece.offset !== offset) {
            throw new ApiError(
                'protocol_mismatch',
                'The Controller sent a piece of the backup this device did not ask for'
            )
        }
        pieces.push(data)
        offset += data.length
        options.onProgress?.({ bytes: offset, total: null })
        if (piece.done) {
            if (!piece.backup) {
                throw new ApiError(
                    'protocol_mismatch',
                    'The Controller finished the backup without its record'
                )
            }
            return { file: concat(pieces, offset), backup: piece.backup }
        }
    }
}

function concat(pieces: Uint8Array[], length: number): Uint8Array {
    const file = new Uint8Array(length)
    let at = 0
    for (const piece of pieces) {
        file.set(piece, at)
        at += piece.length
    }
    return file
}

type Piece = { offset: number; data: string; last: boolean }
type PieceAnswer =
    | { state: 'received'; received: number }
    | { state: 'started' }

/**
 * Sends `file` in pieces of at most `pieceBytes`, from where Core says it
 * is. Resolves once the last piece is sent: answered `started`, or not
 * answered because Core stopped. A refusal still throws.
 */
async function upload(
    file: Uint8Array,
    pieceBytes: number,
    send: (piece: Piece) => Promise<PieceAnswer>,
    isRefusal: (error: unknown) => boolean,
    onProgress?: (progress: BackupTransferProgress) => void
): Promise<void> {
    let offset = 0
    for (;;) {
        const end = Math.min(offset + pieceBytes, file.length)
        const last = end === file.length
        const piece = {
            offset,
            data: b64urlEncode(file.subarray(offset, end)),
            last,
        }
        let answer: PieceAnswer
        try {
            answer = await send(piece)
        } catch (error) {
            if (last && !isRefusal(error)) return
            throw error
        }
        if (answer.state === 'started') return
        if (answer.received <= offset && !last) {
            throw new ApiError(
                'protocol_mismatch',
                'The Controller did not take the piece of the backup'
            )
        }
        offset = answer.received
        onProgress?.({ bytes: offset, total: file.length })
        if (last) return
    }
}

type WaitOptions = WaitForOutcomeOptions & {
    /** Connects again after a read that got no answer. */
    reconnect?: () => Promise<void>
}

export type WaitForOutcomeOptions = {
    /** How often to ask while Core restarts. One second by default. */
    pollIntervalMs?: number
    /** When to give up. Fifteen minutes by default. */
    timeoutMs?: number
    signal?: AbortSignal
}

/**
 * Asks `read` until it gives a finished outcome that isn't `previous`,
 * ignoring errors while Core is away.
 */
export async function waitForOutcome<T, U extends T>(
    read: () => Promise<T>,
    finished: (value: T) => value is U,
    options: WaitOptions,
    isRefusal: (error: unknown) => boolean
): Promise<U> {
    const interval = options.pollIntervalMs ?? 1_000
    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000)
    for (;;) {
        options.signal?.throwIfAborted()
        try {
            const value = await read()
            if (finished(value)) return value
        } catch (error) {
            if (isRefusal(error)) throw error
            await options.reconnect?.().catch(() => {})
        }
        if (Date.now() >= deadline) {
            throw new ApiError(
                'timeout',
                'The Controller did not come back from the restore'
            )
        }
        await new Promise((resolve) => setTimeout(resolve, interval))
    }
}

export type FinishedRestore = Exclude<RestoreOutcome, { state: 'running' }>

/** Whether `outcome` is a finished restore other than `previous`. */
export function isNewFinishedRestore(
    outcome: RestoreOutcome | null,
    previous: RestoreOutcome | null
): outcome is FinishedRestore {
    return (
        outcome !== null &&
        outcome.state !== 'running' &&
        (previous === null || outcome.startedAt !== previous.startedAt)
    )
}

/** `key` as a restore request's `backupKey` or `recoveryKey` field. */
export function restoreKeyFields(key: RestoreKey | null | undefined) {
    if (!key) return {}
    return 'backupKey' in key
        ? { backupKey: b64urlEncode(key.backupKey) }
        : { recoveryKey: key.recoveryKey }
}

export const signedRefusal = (error: unknown) => error instanceof SignedRefusal

/**
 * Throws once the connection learned it must pair again, as when a restored
 * Home doesn't know this Access Client because it paired after the backup
 * was taken: no outcome read will ever be answered.
 */
export function refuseIfUnpaired(connection: ControllerConnection): void {
    const loss = connection.getPairingLoss()
    if (loss) {
        throw new SignedRefusal(
            loss.reason,
            'The Controller no longer knows this device. Pair it again at home.'
        )
    }
}

export type RestoreBackupFileInput = WaitForOutcomeOptions & {
    file: Uint8Array
    /**
     * The key that opens the file, when this Controller doesn't hold it:
     * see `backupKeyFor`, or the Recovery Key the Owner typed.
     */
    key?: RestoreKey | null
    /**
     * The Owner confirmed the Controller the file came from is retired:
     * needed when `isAnotherControllersBackup`, or Core refuses the restore
     * (`needsRetirementConfirmation`).
     */
    previousControllerRetired?: boolean
    onProgress?: (progress: BackupTransferProgress) => void
    /** Called once the file is with the Controller and Core stops. */
    onStarted?: () => void
}

/**
 * Restores `file` onto the Home's Controller, replacing the Home. Call it
 * only after the Owner confirms. Owners only, on a Local link. Resolves
 * with how the restore ended, read once Core is back: a `failed` outcome
 * with `backup_newer_release` names the Release to install first. Throws
 * when Core refuses before the restore starts, such as for a missing or
 * wrong key.
 */
export async function restoreBackupFile(
    connection: ControllerConnection,
    input: RestoreBackupFileInput
): Promise<FinishedRestore> {
    const previous = await connection.getRestoreOutcome()
    const { uploadId, pieceBytes } = await connection.beginRestore({
        confirm: true,
        ...(input.previousControllerRetired
            ? { previousControllerRetired: true }
            : {}),
        ...restoreKeyFields(input.key),
    })
    await upload(
        input.file,
        pieceBytes,
        (piece) => connection.uploadRestorePiece({ uploadId, ...piece }),
        signedRefusal,
        input.onProgress
    )
    input.onStarted?.()
    return await waitForOutcome(
        async () => {
            refuseIfUnpaired(connection)
            return await connection.getRestoreOutcome()
        },
        (outcome): outcome is FinishedRestore =>
            isNewFinishedRestore(outcome, previous),
        // Core restarted, so the link it answered on is gone.
        { ...input, reconnect: () => connection.reprobe() },
        signedRefusal
    )
}

/** A Restore a Home handshake Core refused. */
export class HandshakeRefusal extends ApiError {}

const handshakeRefusal = (error: unknown) => error instanceof HandshakeRefusal

/** Sends one handshake and returns Core's answer, or throws its refusal. */
export async function askHandshake<T extends string>(
    link: LocalLink,
    message: Parameters<LocalLink['handshake']>[0],
    expected: T
): Promise<Extract<Awaited<ReturnType<LocalLink['handshake']>>, { type: T }>> {
    const reply = await link.handshake(message)
    if (reply.type === 'commandResult') {
        throw new HandshakeRefusal(
            reply.error.code,
            reply.error.message,
            undefined,
            reply.error.details
        )
    }
    if (reply.type !== expected) {
        throw new HandshakeRefusal(
            'protocol_mismatch',
            `The Controller answered ${message.type} with ${reply.type}`
        )
    }
    return reply as Extract<
        Awaited<ReturnType<LocalLink['handshake']>>,
        { type: T }
    >
}

/**
 * How Restore a Home ended. Once restored, the Controller has its Home
 * again and answers only its Members: sign in as an Owner of that Home.
 */
export type HomeRestoreResult =
    | { state: 'restored' }
    | Extract<RestoreOutcome, { state: 'failed' }>

/**
 * Opens a Local link to the Controller `controllerId`. Core restarts during
 * a Restore a Home, which closes the link, so the outcome is read on a new
 * one: the restored Home answers as the backup's Controller, and a restore
 * that fails brings the unclaimed one back.
 */
export type OpenHomeRestoreLink = (
    controllerId: string,
    signal?: AbortSignal
) => Promise<LocalLink>

/**
 * Reads how a Restore a Home ended, each time on a new link: from the
 * restored Home, as `homeControllerId`, or else from the unclaimed
 * Controller a failed restore brought back. A restored Home answers
 * `running` until the Archiver's health gate keeps it.
 */
export async function waitForHomeRestore(
    input: WaitForOutcomeOptions & {
        controllerId: string
        openLink: OpenHomeRestoreLink
    },
    homeControllerId: string,
    previous: RestoreOutcome | null,
    read: (link: LocalLink) => Promise<RestoreOutcome | null>,
    isRefusal: (error: unknown) => boolean
): Promise<HomeRestoreResult> {
    const controllers = [...new Set([homeControllerId, input.controllerId])]
    return await waitForOutcome(
        async (): Promise<HomeRestoreResult | null> => {
            let unreached: unknown
            for (const controllerId of controllers) {
                let link: LocalLink
                try {
                    link = await input.openLink(controllerId, input.signal)
                } catch (error) {
                    unreached = error
                    continue
                }
                try {
                    const restore = await read(link)
                    if (!isNewFinishedRestore(restore, previous)) return null
                    return restore.state === 'failed'
                        ? restore
                        : { state: 'restored' }
                } finally {
                    link.close()
                }
            }
            throw unreached
        },
        (result): result is HomeRestoreResult => result !== null,
        input,
        isRefusal
    )
}

export type RestoreHomeInput = WaitForOutcomeOptions & {
    /** The unclaimed Controller, as discovery found it. */
    controllerId: string
    /** Opens a Local link to the Controller `controllerId`. */
    openLink: OpenHomeRestoreLink
    file: Uint8Array
    /**
     * The key that opens the file: see `backupKeyFor`, or the Recovery Key
     * the Owner typed. It is sealed to the Controller's signed start.
     */
    key: RestoreKey | null
    /**
     * The Owner confirmed that the Controller the backup came from is
     * retired, turned off for good: the restored one takes over its Home
     * and identity, and Convex refuses the old one (NEM-147). Ask before
     * calling.
     */
    previousControllerRetired: true
    onProgress?: (progress: BackupTransferProgress) => void
    onStarted?: () => void
}

/**
 * Restore a Home: restores `file` onto an unclaimed Controller whose Claim
 * window is open, instead of claiming it. Nothing secret is sent before
 * the Controller's signed start verifies against `controllerId`.
 */
export async function restoreHomeOverLocalLink(
    input: RestoreHomeInput
): Promise<HomeRestoreResult> {
    const header = readBackupHeader(input.file)
    if (!header) {
        throw new HandshakeRefusal('not_a_backup', 'This file is not a backup')
    }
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
        const { uploadId, pieceBytes } = await askHandshake(
            link,
            {
                type: 'beginHomeRestore',
                runId: start.runId,
                previousControllerRetired: input.previousControllerRetired,
                ...(input.key
                    ? { sealedKey: sealRestoreKey(start, input.key) }
                    : {}),
            },
            'restoreUpload'
        )
        await upload(
            input.file,
            pieceBytes,
            (piece) =>
                askHandshake(
                    link,
                    { type: 'uploadHomeRestorePiece', uploadId, ...piece },
                    'restoreProgress'
                ),
            handshakeRefusal,
            input.onProgress
        )
    } finally {
        link.close()
    }
    input.onStarted?.()
    return await waitForHomeRestore(
        input,
        header.controllerId,
        previous,
        async (link) =>
            (
                await askHandshake(
                    link,
                    { type: 'getHomeRestoreOutcome' },
                    'restoreOutcome'
                )
            ).restore,
        handshakeRefusal
    )
}
