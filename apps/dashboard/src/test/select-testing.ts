import { screen, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'

export async function chooseOption(
    user: UserEvent,
    trigger: HTMLElement,
    name: string
) {
    await user.click(trigger)
    await user.click(await screen.findByRole('option', { name }))
}

export async function optionNames(
    user: UserEvent,
    trigger: HTMLElement
): Promise<string[]> {
    await user.click(trigger)
    const listbox = await screen.findByRole('listbox')
    const names = within(listbox)
        .getAllByRole('option')
        .map((option) => option.textContent ?? '')
    await user.keyboard('{Escape}')
    return names
}
