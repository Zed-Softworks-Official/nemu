import { render, screen } from '@testing-library/react-native'

import { Text } from './text'

it('has a readable color unless it is given another', async () => {
    await render(
        <>
            <Text>plain</Text>
            <Text className="text-destructive text-sm">red</Text>
        </>
    )
    expect(screen.getByText('plain').props.className).toBe('text-foreground')
    expect(screen.getByText('red').props.className).toBe(
        'text-destructive text-sm'
    )
})

it('leaves the font class off, because NativeWind maps it to the system font', async () => {
    await render(<Text className="font-medium">title</Text>)
    expect(screen.getByText('title').props.className).not.toContain('font-sans')
    expect(screen.getByText('title')).toHaveStyle({
        fontFamily: 'Manrope_500Medium',
    })
})
