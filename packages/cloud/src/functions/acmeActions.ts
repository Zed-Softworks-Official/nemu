'use node'

import { X509Certificate } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import acme from 'acme-client'
import { v } from 'convex/values'
import { checkCsr } from '../lib/csr'
import {
    deleteRecordsByName,
    upsertRecord,
    vercelConfigured,
} from '../lib/lanDns'
import { lanHostnameFor, vercelRecordName } from '../lib/lanHostname'
import { internal } from './_generated/api'
import { type ActionCtx, internalAction } from './_generated/server'

// LAN certificates (NEM-122). The Controller makes its key pair and sends a
// CSR (`/controllers/tls/csr`); Convex orders the certificate for that CSR on
// DNS-01 and stores only the chain. Convex never makes or sees a LAN TLS
// private key. The Controller decides when to renew, with a new key.

const PRODUCTION_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory'

function directoryUrl(): string {
    return process.env.ACME_DIRECTORY_URL ?? PRODUCTION_DIRECTORY
}

function zone(): string {
    return process.env.NEMU_LAN_ZONE ?? 'nemu.sh'
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms)
    })
}

async function waitForTxt(fqdn: string, value: string): Promise<void> {
    const resolver = new Resolver()
    resolver.setServers(['8.8.8.8', '1.1.1.1'])
    for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
            const records = await resolver.resolveTxt(fqdn)
            const flat = records.flat().join('')
            if (flat.includes(value)) return
        } catch {
            // NXDOMAIN / SERVFAIL until the TXT is published
        }
        await sleep(2000)
    }
    throw new Error(`ACME TXT for ${fqdn} did not become publicly visible`)
}

export const checkControllerCsr = internalAction({
    args: { csrPem: v.string(), hostname: v.string() },
    returns: v.union(
        v.literal('ok'),
        v.literal('malformed'),
        v.literal('wrong_hostname'),
        v.literal('weak_key'),
        v.literal('bad_signature')
    ),
    handler: async (_ctx, args) => await checkCsr(args.csrPem, args.hostname),
})

async function loadAccountKey(ctx: ActionCtx): Promise<Buffer> {
    const url = directoryUrl()
    const existing = await ctx.runQuery(internal.controllers.getAcmeAccount, {
        directoryUrl: url,
    })
    if (existing) {
        return Buffer.from(existing)
    }
    const created = await acme.crypto.createPrivateKey()
    const pem = created.toString()
    await ctx.runMutation(internal.controllers.upsertAcmeAccount, {
        directoryUrl: url,
        accountKeyPem: pem,
    })
    return Buffer.from(pem)
}

async function acmeClient(ctx: ActionCtx) {
    const accountKey = await loadAccountKey(ctx)
    const client = new acme.Client({
        directoryUrl: directoryUrl(),
        accountKey,
    })
    const contact = process.env.ACME_CONTACT_EMAIL
    await client.createAccount({
        termsOfServiceAgreed: true,
        ...(contact ? { contact: [`mailto:${contact}`] } : {}),
    })
    return client
}

export const issueForController = internalAction({
    args: { controllerId: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        if (!vercelConfigured()) {
            console.warn('Skipping LAN cert issue: VERCEL_TOKEN is not set')
            return null
        }

        const controller = await ctx.runQuery(
            internal.controllers.getForIssue,
            {
                controllerId: args.controllerId,
            }
        )
        if (!controller?.lanIp) {
            return null
        }

        const hostname = lanHostnameFor(controller.controllerId)
        const recordName = vercelRecordName(hostname, zone())
        await upsertRecord(recordName, 'A', controller.lanIp)

        // Convex orders only for a CSR the Controller sent.
        const csr = controller.tlsCsrPem
        if (!csr) {
            return null
        }

        // One order at a time per CSR: the daily cron and a fresh CSR can
        // both ask.
        const claimed = await ctx.runMutation(internal.controllers.beginOrder, {
            controllerId: args.controllerId,
            csrPem: csr,
        })
        if (!claimed) {
            return null
        }

        try {
            const client = await acmeClient(ctx)

            const challengeName = `_acme-challenge.${recordName}`
            const challengeFqdn = `_acme-challenge.${hostname}`

            const certPem = await client.auto({
                csr,
                challengePriority: ['dns-01'],
                skipChallengeVerification: true,
                challengeCreateFn: async (
                    _authz,
                    challenge,
                    keyAuthorization
                ) => {
                    if (challenge.type !== 'dns-01') return
                    await upsertRecord(challengeName, 'TXT', keyAuthorization)
                    await waitForTxt(challengeFqdn, keyAuthorization)
                },
                challengeRemoveFn: async (_authz, challenge) => {
                    if (challenge.type !== 'dns-01') return
                    await deleteRecordsByName(challengeName, 'TXT')
                },
            })

            const parsed = new X509Certificate(certPem)
            const expiresAt = Date.parse(parsed.validTo)
            if (Number.isNaN(expiresAt)) {
                throw new Error('Issued certificate has an unreadable expiry')
            }

            await ctx.runMutation(internal.controllers.saveIssuedCertificate, {
                controllerId: args.controllerId,
                csrPem: csr,
                certPem,
                expiresAt,
                lanHostname: hostname,
            })
        } catch (error) {
            // Any failure releases the claim, so the next try can order.
            await ctx.runMutation(internal.controllers.endOrder, {
                controllerId: args.controllerId,
            })
            throw error
        }
        return null
    },
})

/**
 * Revokes a certificate whose key Convex made, once the Controller has one
 * for its own key: Convex held that key, so the certificate must not stay
 * valid until it expires. The ACME account that ordered it signs the
 * revocation. One that is already revoked or expired is just forgotten.
 */
export const revokeLegacyCertificate = internalAction({
    args: { controllerId: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        const certPem = await ctx.runQuery(
            internal.controllers.getLegacyCertificate,
            { controllerId: args.controllerId }
        )
        if (!certPem) return null

        let expired = false
        try {
            expired =
                Date.parse(new X509Certificate(certPem).validTo) <= Date.now()
        } catch {
            // Unreadable: nothing can revoke it, so forget it.
            expired = true
        }
        if (!expired) {
            const client = await acmeClient(ctx)
            try {
                // RFC 5280 reason 4: superseded.
                await client.revokeCertificate(certPem, { reason: 4 })
            } catch (error) {
                const message = error instanceof Error ? error.message : ''
                if (!/already revoked|expired/i.test(message)) {
                    console.warn(
                        'LAN certificate revocation failed; will retry'
                    )
                    return null
                }
            }
        }
        await ctx.runMutation(internal.controllers.clearLegacyCertificate, {
            controllerId: args.controllerId,
            certPem,
        })
        return null
    },
})

export const renewExpiring = internalAction({
    args: {},
    returns: v.null(),
    handler: async (ctx) => {
        const ids = await ctx.runQuery(
            internal.controllers.listWithLanAddress,
            {}
        )
        for (const controllerId of ids) {
            // One Controller whose order fails must not stop the rest.
            try {
                await ctx.runAction(internal.acmeActions.issueForController, {
                    controllerId,
                })
            } catch {
                console.warn('LAN certificate order failed; retrying tomorrow')
            }
        }
        return null
    },
})
