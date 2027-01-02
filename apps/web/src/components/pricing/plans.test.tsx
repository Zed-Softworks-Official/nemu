import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Plans } from '~/components/pricing/plans'

afterEach(cleanup)

function plan(name: string) {
    return screen.getByRole('region', { name }).textContent
}

it('switches every price between monthly and annual', () => {
    render(<Plans />)
    const billing = screen.getByRole('switch', { name: 'Bill annually' })
    expect(billing.getAttribute('aria-checked')).toBe('false')
    expect(plan('Community')).toContain('$0')
    expect(plan('Nemu Cloud')).toContain('$6.50 a month')
    expect(plan('Nemu Cloud Plus')).toContain('$12 a month')

    fireEvent.click(billing)
    expect(billing.getAttribute('aria-checked')).toBe('true')
    expect(plan('Community')).toContain('$0')
    expect(plan('Nemu Cloud')).toContain('$65 a year')
    expect(plan('Nemu Cloud Plus')).toContain('$120 a year')
    expect(plan('Nemu Cloud')).not.toContain('a month')

    fireEvent.click(billing)
    expect(plan('Nemu Cloud')).toContain('$6.50 a month')
})

it('states the limits of each paid Plan', () => {
    render(<Plans />)
    expect(plan('Nemu Cloud')).toContain('Covers 1 Home')
    expect(plan('Nemu Cloud')).toContain('7 Cloud backups, up to 1\u00a0GB')
    expect(plan('Nemu Cloud Plus')).toContain('Covers up to 3 Homes')
    expect(plan('Nemu Cloud Plus')).toContain(
        '30 Cloud backups for each Home, up to 3\u00a0GB a Home'
    )
})
