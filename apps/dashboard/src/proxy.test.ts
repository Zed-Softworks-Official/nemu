import { unstable_doesMiddlewareMatch as doesProxyMatch } from 'next/experimental/testing/server'
import { type NextFetchEvent, NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import proxy, { config } from './proxy'

const clerk = vi.hoisted(() => ({ saw: vi.fn<(url: string) => void>() }))
vi.mock('@clerk/nextjs/server', () => ({
    clerkMiddleware: () => (request: NextRequest) => clerk.saw(request.url),
}))

const SITE = 'https://dashboard.nemu.test'
const TOKEN = 'customer_session_token=polar_cst_secret'

const visit = (address: string) =>
    proxy(new NextRequest(`${SITE}${address}`), {} as NextFetchEvent)

beforeEach(() => clerk.saw.mockClear())

describe('The billing portal’s sign-in token', () => {
    it.each([
        [`/plan?checkout=done&${TOKEN}`, '/plan?checkout=done'],
        [`/plan?${TOKEN}`, '/plan'],
        [`/plan?checkout=done&${TOKEN}&${TOKEN}`, '/plan?checkout=done'],
        [`/?${TOKEN}`, '/'],
        [`/sign-in?${TOKEN}&a=1`, '/sign-in?a=1'],
    ])('leaves %s before Clerk or a page can read it', async (from, to) => {
        expect(doesProxyMatch({ config, url: from })).toBe(true)
        const response = await visit(from)
        expect(response?.status).toBe(307)
        expect(response?.headers.get('location')).toBe(`${SITE}${to}`)
        expect(JSON.stringify([...(response?.headers ?? [])])).not.toContain(
            'polar_cst'
        )
        expect(clerk.saw).not.toHaveBeenCalled()
    })

    it('leaves every other address to Clerk', async () => {
        await visit('/plan?checkout=done')
        expect(clerk.saw).toHaveBeenCalledExactlyOnceWith(
            `${SITE}/plan?checkout=done`
        )
    })
})
