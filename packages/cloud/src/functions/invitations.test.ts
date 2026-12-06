// NEM-135: Convex holds no Membership role and makes no Membership. The
// Controller publishes signed Invitation projections, Convex keeps the
// latest per Invitation and lists the pending ones to the invitee by email,
// and the Account's Homes come from its active Membership routing
// projections.

import rateLimiter from '@convex-dev/rate-limiter/test'
import {
    ed25519PublicKey,
    ed25519Signer,
    type InvitationProjection,
    type MembershipProjection,
    signInvitationProjection,
    signMembershipProjection,
} from '@nemu/protocol/relay-crypto'
import { convexTest } from 'convex-test'
import { describe, expect, test } from 'vitest'
import { CONTROLLER_JWT_ISSUER } from '../lib/controllerAuth'
import { api } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob('./**/*.*s')

const CONTROLLER_ID = 'nemu_0123456789abcdef0123456789abcdef'
const OTHER_CONTROLLER_ID = 'nemu_fedcba9876543210fedcba9876543210'
// A random ID from before ADR-0041.
const OLD_FORMAT_CONTROLLER_ID = 'nemu_4adba782be5d6af8'
const controllerSecret = new Uint8Array(32).fill(7)
const impostorSecret = new Uint8Array(32).fill(9)

function base64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes))
}

function setup() {
    const t = convexTest(schema, modules)
    rateLimiter.register(t)
    return t
}

type TestConvex = ReturnType<typeof setup>

async function seedController(
    t: TestConvex,
    controllerId = CONTROLLER_ID,
    name = 'Lake House',
    lanHostname?: string
) {
    await t.run(async (ctx) => {
        await ctx.db.insert('controllers', {
            controllerId,
            publicKey: base64(ed25519PublicKey(controllerSecret)),
            name,
            registeredAt: Date.now(),
            ...(lanHostname ? { lanHostname } : {}),
        })
    })
}

function account(subject: string, email?: string) {
    return {
        subject,
        issuer: 'https://clerk.nemu.test',
        ...(email ? { email } : {}),
    }
}

async function post(
    t: TestConvex,
    path: string,
    body: unknown,
    as: string | null = CONTROLLER_ID
) {
    const caller =
        as === null
            ? t
            : t.withIdentity({ subject: as, issuer: CONTROLLER_JWT_ISSUER })
    const response = await caller.fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
}

function invitation(
    overrides: Partial<InvitationProjection> = {}
): InvitationProjection {
    return {
        controllerId: CONTROLLER_ID,
        identityEpoch: 1,
        invitationId: 'invitation-1',
        email: 'guest@example.com',
        state: 'pending',
        sequence: 1,
        ...overrides,
    }
}

async function publishInvitation(
    t: TestConvex,
    overrides: Partial<InvitationProjection> = {},
    secret = controllerSecret
) {
    return await post(t, '/invitations/publish', {
        signed: await signInvitationProjection(
            invitation(overrides),
            ed25519Signer(secret)
        ),
    })
}

async function publishMembership(
    t: TestConvex,
    overrides: Partial<MembershipProjection> = {}
) {
    const projection: MembershipProjection = {
        controllerId: CONTROLLER_ID,
        identityEpoch: 1,
        membershipId: 'membership-1',
        accountId: 'user-owner',
        state: 'active',
        role: 'owner',
        sequence: 1,
        accessClientIds: overrides.state === 'ended' ? [] : ['ac-1'],
        ...overrides,
    }
    const signed = await signMembershipProjection(
        projection,
        ed25519Signer(controllerSecret)
    )
    return await post(t, '/membership/publish', { signed })
}

describe('Signed Invitation projections', () => {
    test('a pending Invitation is listed to the invitee, and only to them', async () => {
        const t = setup()
        await seedController(t)

        expect(await publishInvitation(t)).toEqual({
            status: 200,
            body: { outcome: 'stored' },
        })

        const invitee = t.withIdentity(
            account('user-guest', ' Guest@Example.com ')
        )
        expect(await invitee.query(api.invitations.listMine, {})).toEqual([
            {
                controllerId: CONTROLLER_ID,
                invitationId: 'invitation-1',
                homeName: 'Lake House',
            },
        ])
        const stranger = t.withIdentity(
            account('user-stranger', 'stranger@example.com')
        )
        expect(await stranger.query(api.invitations.listMine, {})).toEqual([])
    })

    test('an Invitation names its Controller and Home, and never a LAN hostname', async () => {
        // An invited browser reaches the Controller by its ID over a Local
        // link (ADR-0044). A hostname left from before NEM-338 is not shown.
        const t = setup()
        const hostname = 'nemu-0123456789abcdef.lan.nemu.sh'
        await seedController(t, CONTROLLER_ID, 'Lake House', hostname)
        await seedController(t, OTHER_CONTROLLER_ID, 'Cabin')
        await publishInvitation(t)
        await post(
            t,
            '/invitations/publish',
            {
                signed: await signInvitationProjection(
                    invitation({
                        controllerId: OTHER_CONTROLLER_ID,
                        invitationId: 'invitation-2',
                    }),
                    ed25519Signer(controllerSecret)
                ),
            },
            OTHER_CONTROLLER_ID
        )

        const invitee = t.withIdentity(
            account('user-guest', 'guest@example.com')
        )
        const listed = await invitee.query(api.invitations.listMine, {})
        expect(listed).toHaveLength(2)
        expect(
            listed.find((row) => row.controllerId === CONTROLLER_ID)
        ).toEqual({
            controllerId: CONTROLLER_ID,
            invitationId: 'invitation-1',
            homeName: 'Lake House',
        })
        expect(
            listed.find((row) => row.controllerId === OTHER_CONTROLLER_ID)
        ).toEqual({
            controllerId: OTHER_CONTROLLER_ID,
            invitationId: 'invitation-2',
            homeName: 'Cabin',
        })
    })

    test('a revoked or accepted Invitation is no longer listed', async () => {
        const t = setup()
        await seedController(t)
        await publishInvitation(t)
        await publishInvitation(t, {
            invitationId: 'invitation-2',
            email: 'guest@example.com',
        })
        const invitee = t.withIdentity(
            account('user-guest', 'guest@example.com')
        )

        await publishInvitation(t, { state: 'revoked', sequence: 2 })
        await publishInvitation(t, {
            invitationId: 'invitation-2',
            state: 'accepted',
            sequence: 3,
        })

        expect(await invitee.query(api.invitations.listMine, {})).toEqual([])
    })

    test('a forged, stale or foreign Invitation is refused', async () => {
        const t = setup()
        await seedController(t)
        await publishInvitation(t, { sequence: 5 })

        expect(await publishInvitation(t, {}, impostorSecret)).toEqual({
            status: 403,
            body: { error: 'bad_signature' },
        })
        expect(
            await publishInvitation(t, { state: 'revoked', sequence: 4 })
        ).toEqual({ status: 200, body: { outcome: 'stale' } })
        expect(
            await publishInvitation(t, { controllerId: OTHER_CONTROLLER_ID })
        ).toEqual({ status: 403, body: { error: 'wrong_controller' } })
        const tampered = await signInvitationProjection(
            invitation({ sequence: 6 }),
            ed25519Signer(controllerSecret)
        )
        tampered.projection.email = 'attacker@example.com'
        expect(
            await post(t, '/invitations/publish', { signed: tampered })
        ).toEqual({ status: 403, body: { error: 'bad_signature' } })

        const rows = await t.run((ctx) => ctx.db.query('invitations').collect())
        expect(rows.map((row) => [row.email, row.state, row.sequence])).toEqual(
            [['guest@example.com', 'pending', 5]]
        )
    })

    test('publishing needs a Controller session', async () => {
        const t = setup()
        await seedController(t)

        expect(
            await post(
                t,
                '/invitations/publish',
                {
                    signed: await signInvitationProjection(
                        invitation(),
                        ed25519Signer(controllerSecret)
                    ),
                },
                null
            )
        ).toEqual({ status: 401, body: { error: 'unauthorized' } })
    })

    test('a row is the Invitation and its signature, with no role or inviter', async () => {
        const t = setup()
        await seedController(t)
        await publishInvitation(t)

        const [row] = await t.run((ctx) =>
            ctx.db.query('invitations').collect()
        )
        const { _id, _creationTime, ...fields } = row ?? {}
        expect(Object.keys(fields).sort()).toEqual([
            'controllerId',
            'email',
            'identityEpoch',
            'invitationId',
            'sequence',
            'signature',
            'state',
        ])
    })
})

describe("An Account's Homes", () => {
    test('come from its active Membership routing projections', async () => {
        const t = setup()
        await seedController(t)
        await seedController(t, OTHER_CONTROLLER_ID, 'Cabin')
        const owner = t.withIdentity(account('user-owner'))

        expect(await owner.query(api.controllers.listMine, {})).toEqual([])
        await publishMembership(t)

        expect(
            (await owner.query(api.controllers.listMine, {})).map(
                (home) => home.controllerId
            )
        ).toEqual([CONTROLLER_ID])

        await publishMembership(t, { state: 'ended', sequence: 2 })
        expect(await owner.query(api.controllers.listMine, {})).toEqual([])
    })

    test('a restored Home lists only under its newest identity epoch', async () => {
        const t = setup()
        await seedController(t)
        const owner = t.withIdentity(account('user-owner'))
        await publishMembership(t)
        // The restored Home no longer has this Membership.
        await publishMembership(t, {
            identityEpoch: 2,
            membershipId: 'membership-2',
            accountId: 'user-other',
        })

        expect(await owner.query(api.controllers.listMine, {})).toEqual([])
    })

    test('leave out a Controller under an ID from before ADR-0041', async () => {
        const t = setup()
        await seedController(
            t,
            OLD_FORMAT_CONTROLLER_ID,
            'Old Home',
            'nemu-4adba782be5d6af8.lan.nemu.sh'
        )
        await t.run(async (ctx) => {
            await ctx.db.insert('membershipRoutes', {
                controllerId: OLD_FORMAT_CONTROLLER_ID,
                identityEpoch: 1,
                membershipId: 'membership-1',
                accountId: 'user-owner',
                state: 'active',
                sequence: 1,
                accessClientIds: ['ac-1'],
                signature: 'signature',
            })
        })
        const owner = t.withIdentity(account('user-owner'))

        expect(await owner.query(api.controllers.listMine, {})).toEqual([])
    })
})

describe('No Membership authority in Convex', () => {
    test('only the signed routing projection holds a role, and there is no pairings table', () => {
        expect(Object.keys(schema.tables)).not.toContain('pairings')
        expect(Object.keys(schema.tables)).not.toContain('invites')
        const withRole = Object.entries(schema.tables)
            .filter(([, table]) =>
                Object.keys(
                    (table.validator as unknown as { fields?: object })
                        .fields ?? {}
                ).includes('role')
            )
            .map(([name]) => name)
        // The Controller signs it (NEM-462); Convex never decides a role.
        expect(withRole).toEqual(['membershipRoutes'])
    })

    test('no module lets an Account create a Membership or an Invitation', async () => {
        expect(Object.keys(modules)).not.toContain('./pairings.ts')
        const invitations = await import('./invitations')
        expect(Object.keys(invitations).sort()).toEqual([
            'listMine',
            'publishInternal',
        ])
    })
})
