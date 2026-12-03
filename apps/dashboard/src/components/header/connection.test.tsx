import { type ConnectionMode, statusFromMode } from '@nemu/protocol'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConnectionBadge } from './connection'

let mode: ConnectionMode = 'probing'

vi.mock('@nemu/controller', () => ({
    useController: () => ({ status: statusFromMode(mode) }),
}))

function badgeIcon() {
    return screen.getByText(statusFromMode(mode).label).querySelector('svg')
}

describe('Connection badge', () => {
    it('spins its icon while connecting', () => {
        mode = 'probing'
        render(<ConnectionBadge />)

        expect(badgeIcon()).toHaveClass('animate-spin')
    })

    it('holds its icon still once connected', () => {
        mode = 'lan'
        render(<ConnectionBadge />)

        expect(badgeIcon()).not.toHaveClass('animate-spin')
    })
})
