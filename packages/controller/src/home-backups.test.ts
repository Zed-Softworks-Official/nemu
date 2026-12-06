// Home backups on an Access Client (NEM-146): an Owner saves the Home as a
// file and restores one, on the Home network only, and Restore a Home puts
// a backup onto an unclaimed Controller. A restore stops Core, so its
// outcome is read once Core is back.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import { b64urlDecode, x25519PublicKey } from '@nemu/protocol/relay-crypto'
import { createMemoryBackupKeyStore } from './backup-key.ts'
import { ControllerConnection } from './connection.ts'
import { FakePairingController } from './fake-pairing-controller.ts'
import {
    backupKeyFor,
    isAnotherControllersBackup,
    needsRetirementConfirmation,
    newerReleaseToInstall,
    readBackupHeader,
    restoreBackupFile,
    restoreHomeOverLocalLink,
    saveLocalBackup,
} from './home-backups.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeBackupFile,
    fakeControllerConnectors,
} from './testing.ts'
import { FakeLinkController } from './transports/fake-local-link.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'

const HOME = 'home-a'
const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)
const connections: ControllerConnection[] = []
const links: LocalLink[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
    for (const link of links.splice(0)) link.close()
})

function home(role: 'owner' | 'member' = 'owner') {
    return new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        role,
    })
}

async function connected(via: 'lan' | 'relay', controller: FakeController) {
    controller.lanReachable = via === 'lan'
    const connection = new ControllerConnection({
        controllerId: HOME,
        reprobeIntervalMs: 5,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

/** A backup file as the Archiver writes it: its clear header, then sealed bytes. */
const backupFile = (header: {
    controllerId: string
    keyGeneration: number
    publicKey: Uint8Array
}) => fakeBackupFile({ ...header, payloadBytes: 23 })

const fast = { pollIntervalMs: 2, timeoutMs: 2_000 }

describe('Saving a local backup', () => {
    it('an Owner on the Home network saves the Home as a file and Core keeps its record', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        const pulled: number[] = []

        const saved = await saveLocalBackup(connection, {
            onProgress: ({ bytes }) => pulled.push(bytes),
        })

        assert.deepEqual(saved.file, controller.homeBackupFile)
        assert.ok(pulled.length > 1, 'the file came in pieces')
        const list = await connection.listBackups()
        assert.deepEqual(list.localBackups, [saved.backup])
        assert.equal(list.keyGeneration, saved.backup.keyGeneration)
    })

    it('deleting a record leaves the other records', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        const first = await saveLocalBackup(connection)
        const second = await saveLocalBackup(connection)

        await connection.deleteLocalBackup(first.backup.id)

        assert.deepEqual(
            (await connection.listBackups()).localBackups.map((b) => b.id),
            [second.backup.id]
        )
    })

    it('is refused over the Relay, and so is a restore', async () => {
        const controller = home()
        const connection = await connected('relay', controller)

        await assert.rejects(saveLocalBackup(connection), ApiError)
        await assert.rejects(
            restoreBackupFile(connection, { file: new Uint8Array(8), ...fast }),
            ApiError
        )
        assert.equal(controller.restores.length, 0)
    })

    it('Members are refused every backup request', async () => {
        const connection = await connected('lan', home('member'))
        const refused = (error: unknown) =>
            error instanceof ApiError && error.code === 'owner_required'

        await assert.rejects(saveLocalBackup(connection), refused)
        await assert.rejects(connection.listBackups(), refused)
        await assert.rejects(connection.deleteLocalBackup('b-1'), refused)
        await assert.rejects(
            restoreBackupFile(connection, { file: new Uint8Array(8), ...fast }),
            refused
        )
    })
})

describe('Restoring a backup file', () => {
    it('sends the file and its key, and reads the outcome once Core is back', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        const store = createMemoryBackupKeyStore()
        const privateKey = crypto.getRandomValues(new Uint8Array(32))
        await store.save('old-home', { generation: 3, privateKey })
        const file = backupFile({
            controllerId: 'old-home',
            keyGeneration: 3,
            publicKey: x25519PublicKey(privateKey),
        })

        const outcome = await restoreBackupFile(connection, {
            file,
            key: await backupKeyFor(file, store),
            previousControllerRetired: true,
            onStarted: () => setTimeout(() => controller.finishRestart(), 20),
            ...fast,
        })

        assert.equal(outcome.state, 'restored')
        assert.equal(controller.restores.length, 1)
        const [restore] = controller.restores
        assert.deepEqual(restore?.file, file)
        assert.deepEqual(b64urlDecode(restore?.key.backupKey ?? ''), privateKey)
    })

    it('a backup of another Controller needs the Owner to confirm that Controller is retired', async () => {
        const controller = home()
        const connection = await connected('lan', controller)
        const privateKey = crypto.getRandomValues(new Uint8Array(32))
        const header = {
            keyGeneration: 3,
            publicKey: x25519PublicKey(privateKey),
        }
        const own = backupFile({ controllerId: HOME, ...header })
        const other = backupFile({ controllerId: 'old-home', ...header })
        // Ask before the restore, and only for another Controller's backup.
        assert.equal(isAnotherControllersBackup(own, HOME), false)
        assert.equal(isAnotherControllersBackup(other, HOME), true)

        const refusal = await restoreBackupFile(connection, {
            file: other,
            key: { backupKey: privateKey },
            ...fast,
        }).catch((error: unknown) => error)

        assert.ok(needsRetirementConfirmation(refusal), String(refusal))
        assert.equal(controller.restores.length, 0)
        const outcome = await restoreBackupFile(connection, {
            file: other,
            key: { backupKey: privateKey },
            previousControllerRetired: true,
            onStarted: () => setTimeout(() => controller.finishRestart(), 20),
            ...fast,
        })
        assert.equal(outcome.state, 'restored')
    })

    it('still reads the outcome when Core stops before answering the last piece', async () => {
        const controller = home()
        controller.restoreAnswer = 'unanswered'
        const connection = await connected('lan', controller)

        const outcome = await restoreBackupFile(connection, {
            file: new Uint8Array(12).fill(7),
            key: { recoveryKey: RECOVERY_KEY },
            onStarted: () => setTimeout(() => controller.finishRestart(), 20),
            ...fast,
        })

        assert.equal(outcome.state, 'restored')
        assert.deepEqual(controller.restores[0]?.key, {
            recoveryKey: RECOVERY_KEY,
        })
    })

    it('reads the outcome once Core is back after its Local link closed as it stopped', async () => {
        const controller = home()
        controller.restoreAnswer = 'unanswered'
        const connection = new ControllerConnection({
            controllerId: HOME,
            // Long enough that only the closed link takes the connection
            // off the Local link while Core is away.
            reprobeIntervalMs: 60_000,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME]: 'client-a',
            }),
            connectors: fakeControllerConnectors(controller),
        })
        connections.push(connection)
        await connection.start()
        const modes: string[] = []
        connection.subscribeStatus((status) => modes.push(status.mode))
        let closedWhileAway = false
        const outcome = await restoreBackupFile(connection, {
            file: new Uint8Array(12).fill(7),
            onStarted: () => {
                closedWhileAway = connection.getStatus().mode !== 'lan'
                setTimeout(() => controller.finishRestart(), 20)
            },
            ...fast,
        })

        assert.equal(outcome.state, 'restored')
        assert.ok(closedWhileAway, `the closed link was noticed: ${modes}`)
        assert.equal(connection.getStatus().mode, 'lan')
    })

    it('a backup from a newer Release names the Release to install first', async () => {
        const controller = home()
        controller.restoreAnswer = {
            refuse: 'backup_newer_release',
            platformVersion: '0.5.0',
        }
        const connection = await connected('lan', controller)

        const refused = await restoreBackupFile(connection, {
            file: new Uint8Array(12),
            ...fast,
        }).then(
            () => null,
            (error: unknown) => error
        )

        assert.equal(newerReleaseToInstall(refused), '0.5.0')
        assert.equal(controller.restores.length, 0)
    })

    it('reports a restore that failed after Core stopped', async () => {
        const controller = home()
        controller.restoreFailure = { code: 'restore_failed' }
        const connection = await connected('lan', controller)

        const outcome = await restoreBackupFile(connection, {
            file: new Uint8Array(12),
            onStarted: () => setTimeout(() => controller.finishRestart(), 20),
            ...fast,
        })

        assert.equal(outcome.state, 'failed')
        assert.equal(
            outcome.state === 'failed' && outcome.code,
            'restore_failed'
        )
    })
})

describe('The Backup key for a file', () => {
    it('is the one this client keeps for the file’s Home and generation', async () => {
        const store = createMemoryBackupKeyStore()
        const privateKey = crypto.getRandomValues(new Uint8Array(32))
        await store.save('old-home', { generation: 2, privateKey })
        const publicKey = x25519PublicKey(privateKey)

        const same = backupFile({
            controllerId: 'old-home',
            keyGeneration: 2,
            publicKey,
        })
        assert.deepEqual(await backupKeyFor(same, store), {
            backupKey: privateKey,
        })
        assert.equal(readBackupHeader(same)?.platformVersion, '0.4.0')

        const older = backupFile({
            controllerId: 'old-home',
            keyGeneration: 1,
            publicKey,
        })
        assert.equal(await backupKeyFor(older, store), null)
        const otherHome = backupFile({
            controllerId: 'other-home',
            keyGeneration: 2,
            publicKey,
        })
        assert.equal(await backupKeyFor(otherHome, store), null)
        assert.equal(await backupKeyFor(new Uint8Array(40), store), null)
    })
})

describe('Restore a Home on an unclaimed Controller', () => {
    function unclaimed() {
        const pairing = new FakePairingController()
        const core = new FakeLinkController({ pairing })
        // As on a real Local link, a link opens only to the Controller asked
        // for: the restored Home answers as the backup's.
        const openLink = async (controllerId: string) => {
            if (controllerId !== pairing.answersAs) {
                throw new ApiError('not_on_home_network', 'Not on this network')
            }
            const link = new LocalLink(dataChannelPipe(core.connect()), {
                handshakeTimeoutMs: 50,
            })
            links.push(link)
            return link
        }
        return { pairing, openLink }
    }

    const file = backupFile({
        controllerId: 'old-home',
        keyGeneration: 1,
        publicKey: x25519PublicKey(crypto.getRandomValues(new Uint8Array(32))),
    })

    it('restores the file with the key sealed to the Controller, and reads the outcome from the restored Home', async () => {
        const { pairing, openLink } = unclaimed()
        const backupKey = crypto.getRandomValues(new Uint8Array(32))

        const result = await restoreHomeOverLocalLink({
            previousControllerRetired: true,
            controllerId: pairing.controllerId,
            openLink,
            file,
            key: { backupKey },
            ...fast,
        })

        assert.deepEqual(result, { state: 'restored' })
        assert.deepEqual(pairing.homeRestores, [{ key: { backupKey }, file }])
    })

    it('reads the outcome on a new link when Core stops before answering', async () => {
        const { pairing, openLink } = unclaimed()
        pairing.homeRestoreAnswer = 'unanswered'

        const result = await restoreHomeOverLocalLink({
            previousControllerRetired: true,
            controllerId: pairing.controllerId,
            openLink,
            file,
            key: { recoveryKey: RECOVERY_KEY },
            ...fast,
        })

        assert.deepEqual(result, { state: 'restored' })
        assert.deepEqual(pairing.homeRestores[0]?.key, {
            recoveryKey: RECOVERY_KEY,
        })
    })

    it('waits out the restored Home’s health gate before calling it restored', async () => {
        const { pairing, openLink } = unclaimed()
        pairing.healthGateReads = 3

        const result = await restoreHomeOverLocalLink({
            previousControllerRetired: true,
            controllerId: pairing.controllerId,
            openLink,
            file,
            key: null,
            ...fast,
        })

        assert.deepEqual(result, { state: 'restored' })
        assert.equal(pairing.homeRestoreOutcome?.state, 'restored')
    })

    it('reports a restored Home that failed its health gate and brought the unclaimed Controller back', async () => {
        const { pairing, openLink } = unclaimed()
        pairing.homeRestoreAnswer = { gateFails: 'health_gate_failed' }
        pairing.healthGateReads = 2

        const result = await restoreHomeOverLocalLink({
            previousControllerRetired: true,
            controllerId: pairing.controllerId,
            openLink,
            file,
            key: null,
            ...fast,
        })

        assert.equal(result.state, 'failed')
        assert.equal(
            result.state === 'failed' ? result.code : null,
            'health_gate_failed'
        )
        assert.equal(pairing.answersAs, pairing.controllerId)
    })

    it('reports a restore that failed and left the Controller unclaimed', async () => {
        const { pairing, openLink } = unclaimed()
        pairing.homeRestoreAnswer = { fail: 'restore_failed' }

        const result = await restoreHomeOverLocalLink({
            previousControllerRetired: true,
            controllerId: pairing.controllerId,
            openLink,
            file,
            key: null,
            ...fast,
        })

        assert.equal(result.state, 'failed')
        assert.equal(pairing.claimed, false)
    })

    it('is refused once the Claim window has closed', async () => {
        const { pairing, openLink } = unclaimed()
        pairing.claimWindowOpen = false

        await assert.rejects(
            restoreHomeOverLocalLink({
                previousControllerRetired: true,
                controllerId: pairing.controllerId,
                openLink,
                file,
                key: null,
                ...fast,
            }),
            (error: unknown) =>
                error instanceof ApiError &&
                error.code === 'claim_window_closed'
        )
        assert.equal(pairing.homeRestores.length, 0)
    })

    it('tells the Controller the Owner confirmed the old Controller is retired', async () => {
        const { pairing, openLink } = unclaimed()

        await restoreHomeOverLocalLink({
            previousControllerRetired: true,
            controllerId: pairing.controllerId,
            openLink,
            file,
            key: null,
            ...fast,
        })

        const begin = pairing.handshakes.find(
            (message) => message.type === 'beginHomeRestore'
        )
        assert.equal(
            begin && 'previousControllerRetired' in begin
                ? begin.previousControllerRetired
                : undefined,
            true
        )
    })

    it('sends nothing to a Controller that is not the one discovered', async () => {
        const { pairing, openLink } = unclaimed()

        await assert.rejects(
            restoreHomeOverLocalLink({
                previousControllerRetired: true,
                controllerId: 'ctl_someone_else',
                // A link that reaches another Controller than the one asked for.
                openLink: () => openLink(pairing.answersAs),
                file,
                key: { recoveryKey: RECOVERY_KEY },
                ...fast,
            }),
            ApiError
        )
        assert.deepEqual(
            pairing.handshakes.map((message) => message.type),
            ['getHomeRestoreOutcome', 'startPairing']
        )
    })
})
