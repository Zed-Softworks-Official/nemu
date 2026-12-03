import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'

describe('Leaving a Home and Access Client revocation over Relay', () => {
    it('sends leaveHome and revokeCurrent with no arguments', () => {
        for (const type of ['leaveHome', 'revokeCurrent'] as const) {
            assert.deepEqual(controllerRequestSchema.parse({ type }), {
                type,
            })
        }
    })
})

describe('Channel handoff on a Local link or over Relay (ADR-0046)', () => {
    const handoff = {
        type: 'approveChannelHandoff',
        dashboard: 'canary',
        pairingToken: 'pairing-token',
        signingKey: 'new-signing-key',
        encryptionKey: 'new-encryption-key',
    }

    it('names the other dashboard and the new Access Client’s keys and Account proof', () => {
        assert.deepEqual(controllerRequestSchema.parse(handoff), handoff)
        for (const field of [
            'dashboard',
            'pairingToken',
            'signingKey',
            'encryptionKey',
        ]) {
            assert.equal(
                controllerRequestSchema.safeParse({
                    ...handoff,
                    [field]: field === 'dashboard' ? 'beta' : '',
                }).success,
                false,
                field
            )
        }
    })

    it('answers with the new Access Client’s grant and the signed Controller encryption key', () => {
        const reply = {
            type: 'channelHandoff',
            controllerId: 'nemu_0123456789abcdef',
            accessClientId: 'ac-2',
            membershipId: 'mem-1',
            grant: 'eyJ.eyJ.sig',
            controllerEncryptionKey: 'controller-encryption-key',
            controllerEncryptionKeySignature: 'controller-signature',
        }
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })
})

describe('Access Clients over Relay (NEM-131)', () => {
    it('lists and revokes Access Clients by Access Client ID', () => {
        assert.deepEqual(
            controllerRequestSchema.parse({ type: 'listAccessClients' }),
            { type: 'listAccessClients' }
        )
        assert.deepEqual(
            controllerRequestSchema.parse({
                type: 'revokeAccessClient',
                accessClientId: 'ac-1',
            }),
            { type: 'revokeAccessClient', accessClientId: 'ac-1' }
        )
        const reply = controllerReplySchema.parse({
            type: 'accessClients',
            accessClients: [
                {
                    id: 'ac-1',
                    label: 'phone',
                    createdAt: '2026-11-27T00:00:00Z',
                    lastSeenAt: null,
                    userId: 'user-1',
                },
            ],
        })
        assert.equal(reply.type, 'accessClients')
    })

    it('has no token actions', () => {
        for (const message of [
            { type: 'listTokens' },
            { type: 'revokeToken', tokenId: 'ac-1' },
        ]) {
            assert.equal(
                controllerRequestSchema.safeParse(message).success,
                false,
                message.type
            )
        }
        assert.equal(
            controllerReplySchema.safeParse({ type: 'tokens', tokens: [] })
                .success,
            false
        )
    })
})

describe('First-Owner bootstrap', () => {
    it('is not a Relay action: it pairs on the home network (NEM-126)', () => {
        const parsed = controllerRequestSchema.safeParse({
            type: 'bootstrapOwner',
            userId: 'u',
            email: 'owner@example.com',
        })
        assert.equal(parsed.success, false)
    })
})

describe('Sealed Relay plaintext (NEM-129)', () => {
    it('has no session mint request or result: no bearer token crosses Relay', () => {
        assert.equal(
            controllerRequestSchema.safeParse({
                type: 'sessionMint',
                userId: 'u',
                email: 'a@example.com',
                clientLabel: 'phone',
            }).success,
            false
        )
        assert.equal(
            controllerReplySchema.safeParse({
                type: 'sessionMintResult',
                clientToken: 'secret',
                controllerId: 'nemu_1',
            }).success,
            false
        )
    })

    it('reads a refused request with its error details', () => {
        const parsed = controllerReplySchema.parse({
            type: 'commandResult',
            ok: false,
            error: {
                code: 'retired_epoch',
                message: 'Try again.',
                details: { identityEpoch: 2 },
            },
        })
        assert.equal(parsed.type, 'commandResult')
    })

    it('reads the Update and Update result in a Relay Release status', () => {
        const reply = {
            type: 'releaseStatus',
            platformVersion: '0.4.9',
            channel: 'stable',
            newerReleaseAvailable: false,
            maintenanceMode: true,
            rollbackSnapshotAvailable: true,
            rollbackStuck: false,
            update: {
                kind: 'install',
                steps: ['preparing', 'installing', 'checkingHealth'],
                step: 'preparing',
                stepProgress: { done: 1024, total: 4096 },
                stuck: false,
            },
            lastUpdateResult: { outcome: 'rollbackStuck' },
        }
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })
})
