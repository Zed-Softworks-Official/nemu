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

export type BackupFileHeader = {
    controllerId: string
    keyGeneration: number
    publicKey: Uint8Array
    platformVersion: string
    createdAt: number
}

const MAGIC = 'NEMUHOME'
const FORMAT_VERSION = 1
const MAX_HEADER_BYTES = 1024 * 1024

function base64Decode(text: string): Uint8Array | null {
    return b64urlDecode(
        text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    )
}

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

export function isAnotherControllersBackup(
    file: Uint8Array,
    controllerId: string
): boolean {
    const header = readBackupHeader(file)
    return header !== null && header.controllerId !== controllerId
}

export function needsRetirementConfirmation(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        error.code === RETIREMENT_CONFIRMATION_REQUIRED_ERROR_CODE
    )
}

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

export function needsRestoreKey(error: unknown): boolean {
    return error instanceof ApiError && restoreKeyRefusal(error.code) !== null
}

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

export type BackupTransferProgress = { bytes: number; total: number | null }

export type SavedLocalBackup = {
    file: Uint8Array
    backup: LocalBackupRecord
}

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
                'The Controller sent a piece of the backup this phone or browser didn’t ask for'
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
    reconnect?: () => Promise<void>
}

export type WaitForOutcomeOptions = {
    pollIntervalMs?: number
    timeoutMs?: number
    signal?: AbortSignal
}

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

export function restoreKeyFields(key: RestoreKey | null | undefined) {
    if (!key) return {}
    return 'backupKey' in key
        ? { backupKey: b64urlEncode(key.backupKey) }
        : { recoveryKey: key.recoveryKey }
}

export const signedRefusal = (error: unknown) => error instanceof SignedRefusal

export function refuseIfUnpaired(connection: ControllerConnection): void {
    const loss = connection.getPairingLoss()
    if (loss) {
        throw new SignedRefusal(
            loss.reason,
            'The Controller no longer knows this phone or browser. Pair it again at home.'
        )
    }
}

export type RestoreBackupFileInput = WaitForOutcomeOptions & {
    file: Uint8Array
    key?: RestoreKey | null
    previousControllerRetired?: boolean
    onProgress?: (progress: BackupTransferProgress) => void
    onStarted?: () => void
}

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
        { ...input, reconnect: () => connection.reprobe() },
        signedRefusal
    )
}

export class HandshakeRefusal extends ApiError {}

const handshakeRefusal = (error: unknown) => error instanceof HandshakeRefusal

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

export type HomeRestoreResult =
    | { state: 'restored' }
    | Extract<RestoreOutcome, { state: 'failed' }>

export type OpenHomeRestoreLink = (
    controllerId: string,
    signal?: AbortSignal
) => Promise<LocalLink>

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
    controllerId: string
    openLink: OpenHomeRestoreLink
    file: Uint8Array
    key: RestoreKey | null
    previousControllerRetired: true
    onProgress?: (progress: BackupTransferProgress) => void
    onStarted?: () => void
}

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
