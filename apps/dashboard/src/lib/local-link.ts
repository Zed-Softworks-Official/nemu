import { api } from '@nemu/cloud'
import type { LocalLinkSetupApi } from '@nemu/controller'

import { env } from '~/env'

export const localLinkSetupApi: LocalLinkSetupApi = {
    postOffer: api.setup.postOffer,
    answer: api.setup.answer,
}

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
