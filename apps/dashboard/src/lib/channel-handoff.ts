import {
    type ChannelHandoffGrant,
    type ChannelHandoffOffer,
    channelHandoffGrantSchema,
    channelHandoffOfferSchema,
} from '@nemu/controller'
import { isControllerId } from '@nemu/protocol/relay-crypto'
import { z } from 'zod'

import { OTHER_DASHBOARD_URL } from '~/lib/dashboard-channel'
import { navigateAway } from '~/lib/navigate-away'

const HANDOFF_PAGE = '/handoff'
const APPROVE_PAGE = '/handoff/approve'

export const PENDING_HANDOFF_MS = 10 * 60_000

const STAY_KEY = 'nemu.dashboard.stay'
const KEPT_HANDOFF_KEY = 'nemu.dashboard.handoff'
const STARTED_HANDOFF_KEY = 'nemu.dashboard.handoffStarted'

const startedHandoffSchema = z.object({
    controllerId: z.string(),
    expiresAt: z.number(),
})

const keptHandoffSchema = z.object({
    pathname: z.string(),
    controller: z.string().nullable(),
    fragment: z.string(),
    expiresAt: z.number(),
})

export const handoffFailureSchema = z.enum([
    'broken',
    'unpaired',
    'refused',
    'unreachable',
    'expired',
    'unsupported',
])
export type HandoffFailure = z.infer<typeof handoffFailureSchema>

export type HandoffLocation = {
    controllerId: string
    path: string
    switching: boolean
} & (
    | { kind: 'start' }
    | { kind: 'failed'; failed: HandoffFailure }
    | { kind: 'offer'; offer: ChannelHandoffOffer }
    | { kind: 'grant'; grant: ChannelHandoffGrant }
)

function ownPath(path: string | null): string {
    if (
        !path?.startsWith('/') ||
        path.startsWith('//') ||
        path.includes('\\')
    ) {
        return '/'
    }
    return path
}

const BROKEN = Symbol('broken')

function fromFragment<T>(
    fragment: URLSearchParams,
    name: string,
    schema: z.ZodType<T>
): T | null | typeof BROKEN {
    const raw = fragment.get(name)
    if (raw === null) return null
    try {
        const parsed = schema.safeParse(JSON.parse(raw))
        return parsed.success ? parsed.data : BROKEN
    } catch {
        return BROKEN
    }
}

function readHandoffLocation(href: string): HandoffLocation | null {
    const url = new URL(href)
    const controllerId = url.searchParams.get('controller')
    if (!controllerId || !isControllerId(controllerId)) return null
    const fragment = new URLSearchParams(url.hash.slice(1))
    const offer = fromFragment(fragment, 'offer', channelHandoffOfferSchema)
    const grant = fromFragment(fragment, 'grant', channelHandoffGrantSchema)
    if (offer === BROKEN || grant === BROKEN || (offer && grant)) return null
    const place = {
        controllerId,
        path: ownPath(url.searchParams.get('path')),
        switching: url.searchParams.get('switch') === '1',
    }
    const failed = url.searchParams.get('failed')
    if (failed) {
        return {
            ...place,
            kind: 'failed',
            failed: handoffFailureSchema.safeParse(failed).data ?? 'broken',
        }
    }
    if (offer) return { ...place, kind: 'offer', offer }
    if (grant) return { ...place, kind: 'grant', grant }
    return { ...place, kind: 'start' }
}

export function keepHandoffThroughSignIn(): void {
    const { pathname, search, hash } = window.location
    if (!hash) return
    try {
        sessionStorage.setItem(
            KEPT_HANDOFF_KEY,
            JSON.stringify({
                pathname,
                controller: new URLSearchParams(search).get('controller'),
                fragment: hash,
                expiresAt: Date.now() + PENDING_HANDOFF_MS,
            } satisfies z.infer<typeof keptHandoffSchema>)
        )
    } catch {}
}

function takeKeptFragment(): z.infer<typeof keptHandoffSchema> | null {
    try {
        const raw = sessionStorage.getItem(KEPT_HANDOFF_KEY)
        sessionStorage.removeItem(KEPT_HANDOFF_KEY)
        if (!raw) return null
        const kept = keptHandoffSchema.safeParse(JSON.parse(raw))
        return kept.success && kept.data.expiresAt > Date.now()
            ? kept.data
            : null
    } catch {
        return null
    }
}

export function takeHandoffLocation(): HandoffLocation | null {
    const kept = takeKeptFragment()
    const url = new URL(window.location.href)
    window.history.replaceState(null, '', `${url.pathname}${url.search}`)
    if (
        !url.hash &&
        kept?.pathname === url.pathname &&
        kept.controller === url.searchParams.get('controller')
    ) {
        url.hash = kept.fragment
    }
    return readHandoffLocation(url.toString())
}

function handoffQuery(controllerId: string, path: string): URLSearchParams {
    return new URLSearchParams({ controller: controllerId, path })
}

export function ownHandoffPath(controllerId: string, path: string): string {
    return `${HANDOFF_PAGE}?${handoffQuery(controllerId, path)}`
}

export function switchHomePath(controllerId: string, path: string): string {
    const query = handoffQuery(controllerId, path)
    query.set('switch', '1')
    return `${HANDOFF_PAGE}?${query}`
}

export function handOffToOtherDashboard(
    controllerId: string,
    path: string
): void {
    try {
        sessionStorage.setItem(
            STARTED_HANDOFF_KEY,
            JSON.stringify({
                controllerId,
                expiresAt: Date.now() + PENDING_HANDOFF_MS,
            } satisfies z.infer<typeof startedHandoffSchema>)
        )
    } catch {}
    navigateAway(`${OTHER_DASHBOARD_URL}${ownHandoffPath(controllerId, path)}`)
}

export function takeStartedHandoff(controllerId: string): boolean {
    try {
        const raw = sessionStorage.getItem(STARTED_HANDOFF_KEY)
        sessionStorage.removeItem(STARTED_HANDOFF_KEY)
        if (!raw) return false
        const started = startedHandoffSchema.safeParse(JSON.parse(raw))
        return (
            started.success &&
            started.data.controllerId === controllerId &&
            started.data.expiresAt > Date.now()
        )
    } catch {
        return false
    }
}

export function approveUrl(
    controllerId: string,
    path: string,
    offer: ChannelHandoffOffer
): string {
    const fragment = new URLSearchParams({ offer: JSON.stringify(offer) })
    return `${OTHER_DASHBOARD_URL}${APPROVE_PAGE}?${handoffQuery(controllerId, path)}#${fragment}`
}

export function returnUrl(
    controllerId: string,
    path: string,
    outcome: { grant: ChannelHandoffGrant } | { failed: HandoffFailure }
): string {
    const query = handoffQuery(controllerId, path)
    if ('failed' in outcome) {
        query.set('failed', outcome.failed)
        return `${OTHER_DASHBOARD_URL}${HANDOFF_PAGE}?${query}`
    }
    const fragment = new URLSearchParams({
        grant: JSON.stringify(outcome.grant),
    })
    return `${OTHER_DASHBOARD_URL}${HANDOFF_PAGE}?${query}#${fragment}`
}

export function otherDashboardHost(): string {
    return new URL(OTHER_DASHBOARD_URL).host
}

export function otherDashboardStayUrl(path = '/'): string {
    const url = new URL(ownPath(path), OTHER_DASHBOARD_URL)
    url.searchParams.set('stay', '1')
    return url.toString()
}

function stayInAddress(): boolean {
    return new URLSearchParams(window.location.search).get('stay') === '1'
}

export function stayRequested(): boolean {
    if (stayInAddress()) return true
    try {
        return sessionStorage.getItem(STAY_KEY) === '1'
    } catch {
        return false
    }
}

export function rememberStayRequest(): void {
    if (!stayInAddress()) return
    try {
        sessionStorage.setItem(STAY_KEY, '1')
    } catch {}
}

export function sectionPath(path: string): string {
    return `/${new URL(path, 'https://nemu.invalid').pathname.split('/')[1]}`
}

export function currentPath(): string {
    const query = new URLSearchParams(window.location.search)
    query.delete('stay')
    const search = query.toString()
    return `${window.location.pathname}${search ? `?${search}` : ''}`
}
