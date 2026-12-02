import { api } from '@nemu/cloud'
import type { LocalLinkSetupApi } from '@nemu/controller'

import { env } from '~/env'

/** The Convex setup mailbox the browser opens Local links through (ADR-0044). */
export const localLinkSetupApi: LocalLinkSetupApi = {
    postOffer: api.setup.postOffer,
    answer: api.setup.answer,
}

/**
 * Where this deployment serves its HTTP actions: `*.convex.site` for a
 * `*.convex.cloud` deployment, the next port up for a local backend.
 */
export function convexSiteUrl(convexUrl: string): string {
    const url = new URL(convexUrl)
    if (url.hostname.endsWith('.convex.cloud')) {
        url.hostname = url.hostname.replace(/\.convex\.cloud$/, '.convex.site')
    } else if (url.port) {
        url.port = String(Number(url.port) + 1)
    }
    return url.toString().replace(/\/$/, '')
}

export const CONVEX_SITE_URL =
    env.NEXT_PUBLIC_CONVEX_SITE_URL ?? convexSiteUrl(env.NEXT_PUBLIC_CONVEX_URL)
