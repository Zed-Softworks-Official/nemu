// The browser's Updater link (ADR-0044): while the dashboard has a Local
// link to Core, it asks Core to set up a second link to the Updater, and
// follows a running Update over it while Core is down.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import type { UpdateStatusResponse } from '@nemu/protocol'
import {
    deriveControllerId,
    ed25519PublicKey,
    ed25519Signer,
    type LocalLinkPeer,
    signLocalLinkAnswer,
} from '@nemu/protocol/relay-crypto'
import { ControllerConnection } from './connection.ts'
import {
    FakeLinkController,
    FakePeerConnection,
    FakeUpdater,
} from './transports/fake-local-link.ts'
import { FakeRelayMailbox } from './transports/fake-relay-mailbox.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'
import { openUpdaterLink } from './transports/local-link-open.ts'
import {
    createMemoryUpdateMemoryStore,
    UPDATE_POLL_MS,
    UPDATE_SILENCE_LIMIT_MS,
    type UpdateMemoryStore,
} from './update-follower.ts'

const MINUTE = 60_000

/** A Home whose Controller ID derives from the fake Controller's key. */
const HOME = deriveControllerId(
    ed25519PublicKey(new FakeRelayMailbox().controllerSigningSecret)
)

const INSTALL_STEPS: Array<'preparing' | 'installing' | 'checkingHealth'> = [
    'preparing',
    'installing',
    'checkingHealth',
]

const connections: ControllerConnection[] = []

beforeEach(() =>
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
)
afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
    mock.timers.reset()
})

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve))
    }
}

async function pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 1_000) {
        mock.timers.tick(Math.min(1_000, left))
        await settle()
    }
}

function release(
    update?: UpdateStatusResponse['update']
): UpdateStatusResponse {
    return {
        platformVersion: '0.3.0',
        channel: 'stable',
        newerReleaseAvailable: false,
        maintenanceMode: update !== undefined,
        rollbackSnapshotAvailable: false,
        rollbackStuck: false,
        ...(update && { update }),
    }
}

async function home(answerPeer: LocalLinkPeer = 'updater') {
    let releaseStatus = release()
    const controller: FakeRelayMailbox = new FakeRelayMailbox({
        controllerId: HOME,
        answer: async (message) => {
            switch (message.type) {
                case 'watchCapabilityChanges':
                    return { type: 'capabilityWatchAck' }
                case 'getDevices':
                    return { type: 'devices', devices: [] }
                case 'getSession':
                    return { type: 'session', role: 'member' }
                case 'releaseStatus':
                    return { type: 'releaseStatus', ...releaseStatus }
                case 'openUpdaterLink': {
                    const secret = controller.controllerSigningSecret
                    const fingerprint = `sha-256 ${'CD:'.repeat(31)}CD`
                    const signed = await signLocalLinkAnswer(
                        ed25519Signer(secret),
                        {
                            peer: answerPeer,
                            controllerId: HOME,
                            publicKey: ed25519PublicKey(secret),
                            offer: String(message.offer),
                            answer: `v=0\r\na=fingerprint:${fingerprint}\r\n`,
                            fingerprint,
                        }
                    )
                    return { type: 'updaterLink', ...signed }
                }
                default:
                    return undefined
            }
        },
    })
    await controller.pair()
    const core = new FakeLinkController({ envelopes: controller })
    const updater = new FakeUpdater()
    let probes = 0
    const connect = (
        updateMemoryStore: UpdateMemoryStore = createMemoryUpdateMemoryStore()
    ) => {
        const connection = new ControllerConnection({
            controllerId: HOME,
            accessClientKeyStore: controller.keyStore,
            reprobeIntervalMs: 1_000,
            localLinkRetryMs: 1_000,
            updateMemoryStore,
            connectors: {
                createRelayTransport: () => null,
                openLocalLink: async () =>
                    new LocalLink(dataChannelPipe(core.connect())),
                openUpdaterLink: (options) =>
                    openUpdaterLink({
                        ...options,
                        createPeerConnection: () =>
                            new FakePeerConnection(updater),
                    }),
                readUpdaterStatus: async () => {
                    probes += 1
                    throw new Error('the browser has no plain-HTTP path')
                },
            },
        })
        connections.push(connection)
        return connection
    }
    return {
        controller,
        core,
        updater,
        connect,
        setRelease: (status: UpdateStatusResponse) => {
            releaseStatus = status
        },
        probes: () => probes,
    }
}

function coreGoesDown(core: FakeLinkController): void {
    core.reachable = false
    core.closeLinks()
}

describe('The Updater link', () => {
    it("is refused when Core's signature is for its own link, not the Updater's", async () => {
        const { core, updater, connect } = await home('core')
        const connection = connect()

        await connection.start()
        await settle()

        assert.equal(connection.getStatus().mode, 'lan')
        assert.equal(core.open, 1)
        assert.equal(updater.open, 0)
    })

    it('is set up through Core and follows the Update while Core is down', async () => {
        const { controller, core, updater, connect, setRelease } = await home()
        const connection = connect()

        await connection.start()
        await settle()

        assert.equal(connection.getStatus().mode, 'lan')
        assert.equal(updater.open, 1)
        assert.ok(
            controller.opened.some(
                (message) => message.type === 'openUpdaterLink'
            ),
            'the offer went to Core as a Controller request'
        )

        setRelease(
            release({
                kind: 'install',
                steps: INSTALL_STEPS,
                step: 'preparing',
                stepProgress: { done: 0, total: 0 },
                stuck: false,
            })
        )
        await connection.getReleaseStatus()
        await settle()
        assert.equal(connection.getFollowedUpdate().phase, 'updating')

        coreGoesDown(core)
        updater.status = {
            updating: true,
            kind: 'install',
            step: 'installing',
            stepProgress: { done: 2, total: 5 },
        }
        await pass(UPDATE_POLL_MS)

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'updating',
            kind: 'install',
            steps: INSTALL_STEPS,
            step: 'installing',
            stepProgress: { done: 2, total: 5 },
        })
        assert.equal(updater.open, 1, 'the link outlives Core’s')
    })

    it('shows restarting when the Updater restarts, and reopens through Core once Core answers', async () => {
        const { core, updater, connect, setRelease } = await home()
        const connection = connect()
        await connection.start()
        setRelease(
            release({
                kind: 'install',
                steps: INSTALL_STEPS,
                step: 'installing',
                stepProgress: { done: 1, total: 5 },
                stuck: false,
            })
        )
        await connection.getReleaseStatus()
        await settle()

        coreGoesDown(core)
        updater.reachable = false
        updater.exit()
        await pass(UPDATE_POLL_MS)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        updater.reachable = true
        core.reachable = true
        await pass(2_000)

        assert.equal(connection.getStatus().mode, 'lan')
        assert.equal(updater.opened, 2)
        assert.equal(updater.open, 1)
    })

    it('shows restarting when the dashboard opens while Core is down, then unreachable after 45 minutes', async () => {
        const { core, updater, connect, probes } = await home()
        const store = createMemoryUpdateMemoryStore()
        await store.save(HOME, { kind: 'install', heardAt: Date.now() })
        core.reachable = false
        const connection = connect(store)

        await connection.start()
        await settle()

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })
        await pass(UPDATE_SILENCE_LIMIT_MS - MINUTE)
        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'restarting',
            kind: 'install',
        })

        await pass(MINUTE + UPDATE_POLL_MS)

        assert.deepEqual(connection.getFollowedUpdate(), {
            phase: 'unreachable',
        })
        assert.equal(updater.opened, 0, 'no Updater link without Core')
        assert.equal(probes(), 0, 'the browser never probes plain HTTP')
    })
})
