import { render, screen } from '@testing-library/react-native'
import { compile } from 'react-native-css/compiler'
import { AssetRegistry, View } from 'react-native-css/components'
import { StyleCollection } from 'react-native-css/native-internal'

const CSS = `
:root { --primary: #398cfa; }
.dark { --primary: #398cfb; }
.tint { background-color: var(--primary); }
.tint { background-color: color-mix(in oklab, var(--primary) 10%, transparent); }
`

it('draws a tinted token the way Metro delivers it to the phone', async () => {
    StyleCollection.inject(
        JSON.parse(JSON.stringify(compile(CSS).stylesheet()))
    )
    await render(<View className="tint" testID="tint" />)
    expect(screen.getByTestId('tint')).toHaveStyle({
        backgroundColor: 'rgba(57, 140, 250, 0.1)',
    })
})

it('passes the asset registry through, because Expo loads fonts with it', () => {
    expect(typeof AssetRegistry.getAssetByID).toBe('function')
})
