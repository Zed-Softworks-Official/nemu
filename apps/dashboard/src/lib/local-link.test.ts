import { describe, expect, it, vi } from 'vitest'

vi.mock('@nemu/cloud', () => ({
    api: { setup: { postOffer: 'setup.postOffer', answer: 'setup.answer' } },
}))

import { convexSiteUrl } from './local-link'

describe('convexSiteUrl', () => {
    it('serves a cloud deployment’s HTTP actions from its .convex.site host', () => {
        expect(convexSiteUrl('https://kind-goat-123.convex.cloud')).toBe(
            'https://kind-goat-123.convex.site'
        )
    })

    it('serves a local backend’s HTTP actions on the next port', () => {
        expect(convexSiteUrl('http://127.0.0.1:3210')).toBe(
            'http://127.0.0.1:3211'
        )
    })
})
