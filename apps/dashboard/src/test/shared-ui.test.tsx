import { Button } from '@nemu/ui/components/button'
import { Dialog, DialogTrigger } from '@nemu/ui/components/dialog'
import { Empty, EmptyTitle } from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import { Slider } from '@nemu/ui/components/slider'
import { render, screen } from '@testing-library/react'
import { SaveIcon } from 'lucide-react'
import { expect, it } from 'vitest'

const spinnerIn = (element: HTMLElement) =>
    element.querySelector('.animate-spin')

it('shows a spinner in a busy Button and keeps its label', () => {
    const { rerender } = render(
        <Button busy>
            <SaveIcon data-icon="inline-start" />
            Saving…
        </Button>
    )
    const button = screen.getByRole('button', { name: 'Saving…' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(spinnerIn(button)).not.toBeNull()

    rerender(<Button>Save</Button>)
    expect(button).not.toHaveAttribute('aria-busy')
    expect(spinnerIn(button)).toBeNull()
})

it('puts the spinner inside the link a busy Button renders as', () => {
    render(
        <Button asChild busy>
            <a href="/devices">Opening…</a>
        </Button>
    )
    const link = screen.getByRole('link', { name: 'Opening…' })
    expect(spinnerIn(link)).not.toBeNull()
})

it('lets a Button hand its look to a trigger that wraps a link', () => {
    render(
        <Dialog>
            <Button asChild>
                <DialogTrigger asChild>
                    <a href="/devices">Devices</a>
                </DialogTrigger>
            </Button>
        </Dialog>
    )
    expect(screen.getByRole('link', { name: 'Devices' })).toHaveAttribute(
        'data-slot',
        'button'
    )
})

it('names a Slider’s thumb and says its value in words', () => {
    render(<Slider aria-label="Brightness" aria-valuetext="40%" value={[40]} />)
    expect(screen.getByRole('slider', { name: 'Brightness' })).toHaveAttribute(
        'aria-valuetext',
        '40%'
    )
})

it('announces only a failed Empty', () => {
    const { rerender } = render(
        <Empty failed>
            <EmptyTitle>Couldn’t load the Rooms</EmptyTitle>
        </Empty>
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
        'Couldn’t load the Rooms'
    )
    rerender(
        <Empty>
            <EmptyTitle>No Rooms yet</EmptyTitle>
        </Empty>
    )
    expect(screen.queryByRole('alert')).toBeNull()
})

it('shows a spinner in a busy Notice', () => {
    render(<Notice busy title="Connecting…" />)
    expect(spinnerIn(screen.getByRole('status'))).not.toBeNull()
})
