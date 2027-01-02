import { ClerkAPIResponseError } from '@clerk/nextjs/errors'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WaitlistForm } from '~/components/waitlist-form'

const clerk = vi.hoisted(() => ({
    loaded: true,
    status: 'ready',
    joinWaitlist: vi.fn(),
}))

vi.mock('@clerk/nextjs', () => ({
    Show: ({ children }: { children: React.ReactNode }) => children,
    SignInButton: ({ children }: { children: React.ReactNode }) => children,
    useClerk: () => clerk,
}))

beforeEach(() => {
    clerk.loaded = true
    clerk.status = 'ready'
    clerk.joinWaitlist.mockReset()
})
afterEach(cleanup)

function submit() {
    render(<WaitlistForm />)
    fireEvent.change(screen.getByLabelText('Email address'), {
        target: { value: 'kim@example.com' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Join the waitlist' }))
}

it('shows a busy, disabled button while sending, then the confirmation', async () => {
    let answer: (entry: unknown) => void = () => {}
    clerk.joinWaitlist.mockReturnValue(
        new Promise((resolve) => {
            answer = resolve
        })
    )
    submit()
    const button = screen.getByRole('button', { name: 'Joining…' })
    expect(button).toHaveProperty('disabled', true)
    expect(button.getAttribute('aria-busy')).toBe('true')
    answer({ id: 'wait_1' })
    const notice = await screen.findByRole('status')
    expect(notice.textContent).toContain(
        'We’ll email kim@example.com when your spot opens.'
    )
    expect(document.activeElement).toBe(notice)
})

it('does not confirm when Clerk drops the request offline', async () => {
    clerk.joinWaitlist.mockResolvedValue({ id: '' })
    submit()
    expect((await screen.findByRole('alert')).textContent).toContain(
        'Couldn’t join the waitlist'
    )
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
})

it('shows a failure when the request throws', async () => {
    clerk.joinWaitlist.mockRejectedValue(new TypeError('Failed to fetch'))
    submit()
    expect((await screen.findByRole('alert')).textContent).toContain(
        'Your place isn’t confirmed.'
    )
})

it('points a refused address back at the field', async () => {
    clerk.joinWaitlist.mockRejectedValue(
        new ClerkAPIResponseError('invalid', {
            status: 422,
            data: [
                {
                    code: 'form_param_format_invalid',
                    message: 'invalid',
                    meta: { param_name: 'email_address' },
                },
            ],
        })
    )
    submit()
    const error = await screen.findByRole('alert')
    const input = screen.getByLabelText('Email address')
    expect(input.getAttribute('aria-describedby')).toBe(error.id)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'sam@example.com' } })
    expect(screen.queryByRole('alert')).toBeNull()
})

it('cannot submit before Clerk loads, and says when it cannot load', () => {
    clerk.loaded = false
    const { rerender } = render(<WaitlistForm />)
    expect(
        screen.getByRole('button', { name: 'Join the waitlist' })
    ).toHaveProperty('disabled', true)
    clerk.status = 'error'
    rerender(<WaitlistForm />)
    expect(screen.getByRole('alert').textContent).toContain(
        'Couldn’t load the waitlist'
    )
})
