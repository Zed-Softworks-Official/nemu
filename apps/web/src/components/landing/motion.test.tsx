import { act } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { beforeAll, expect, it, vi } from 'vitest'
import { Reveal, RevealOnMount } from '~/components/landing/motion'

const query = { matches: false, listeners: new Set<() => void>() }

function setReducedMotion(matches: boolean) {
    query.matches = matches
    for (const listener of query.listeners) listener()
}

beforeAll(() => {
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        }
    )
    vi.stubGlobal('matchMedia', () => ({
        get matches() {
            return query.matches
        },
        addEventListener: (_: string, listener: () => void) =>
            query.listeners.add(listener),
    }))
})

it.each([
    ['Reveal', Reveal],
    ['RevealOnMount', RevealOnMount],
])('%s hydrates without a mismatch under reduced motion', async (_, Motion) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    setReducedMotion(false)
    container.innerHTML = renderToString(<Motion>Hello</Motion>)
    setReducedMotion(true)
    await act(async () => {
        hydrateRoot(container, <Motion>Hello</Motion>)
    })
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
})
