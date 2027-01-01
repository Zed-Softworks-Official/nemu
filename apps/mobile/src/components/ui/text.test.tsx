import { render, screen } from '@testing-library/react-native'

import { Text } from './text'

it('has a readable color unless it is given another', async () => {
    await render(
        <>
            <Text>plain</Text>
            <Text className="text-destructive text-sm">red</Text>
        </>
    )
    expect(screen.getByText('plain').props.className).toBe(
        'font-sans text-foreground'
    )
    expect(screen.getByText('red').props.className).toBe(
        'font-sans text-destructive text-sm'
    )
})
