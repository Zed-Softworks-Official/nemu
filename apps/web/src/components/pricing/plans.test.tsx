import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Plans } from '~/components/pricing/plans'

afterEach(cleanup)

const prices = () =>
    screen
        .getAllByRole('columnheader')
        .map((header) => header.textContent?.replace(/\s+/g, ' '))

const row = (name: string) =>
    [
        ...(screen.getByRole('rowheader', { name }).closest('tr')?.cells ?? []),
    ].map((cell) => cell.textContent?.replace('—', ''))

it('switches every price between monthly and yearly', () => {
    render(<Plans />)
    const monthly = [
        'Community Free forever',
        'Cloud $6.50 a month',
        'Cloud+ $12 a month',
    ]
    expect(prices()).toEqual(monthly)

    const billing = screen.getByRole('switch', { name: 'Pay yearly' })
    fireEvent.click(billing)
    expect(prices()).toEqual([
        'Community Free forever',
        'Cloud $66 a year',
        'Cloud+ $120 a year',
    ])

    fireEvent.click(billing)
    expect(prices()).toEqual(monthly)
})

it('compares what each Plan includes', () => {
    render(<Plans />)
    expect(row('Control at home').slice(1)).toEqual([
        'Included',
        'Included',
        'Included',
    ])
    expect(row('Remote access').slice(1)).toEqual([
        'Not included',
        'Included',
        'Included',
    ])
    expect(row('Homes covered').slice(1)).toEqual(['Not included', '1', '3'])
    expect(row('Cloud backups per Home').slice(1)).toEqual([
        'Not included',
        '7',
        '30',
    ])
    expect(row('Backup storage per Home').slice(1)).toEqual([
        'Not included',
        '1\u00a0GB',
        '3\u00a0GB',
    ])
})
