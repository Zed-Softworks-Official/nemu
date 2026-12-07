import { ApiError } from '@nemu/protocol'
import { isControllerId } from '@nemu/protocol/relay-crypto'
import { z } from 'zod'

const onYourNetworkSchema = z.object({
    controllers: z.array(
        z.object({ controllerId: z.string(), name: z.string() })
    ),
})

export type ControllerOnYourNetwork = { controllerId: string; name: string }

export async function controllersOnYourNetwork(options: {
    siteUrl: string
    token: string
    fetch?: typeof fetch
}): Promise<ControllerOnYourNetwork[]> {
    const response = await (options.fetch ?? fetch)(
        `${options.siteUrl.replace(/\/$/, '')}/controllers/on-your-network`,
        { headers: { authorization: `Bearer ${options.token}` } }
    )
    if (!response.ok) {
        throw new ApiError(
            'network_error',
            `Listing the Controllers on this network failed (${response.status})`,
            response.status
        )
    }
    const { controllers } = onYourNetworkSchema.parse(await response.json())
    return controllers.filter((controller) =>
        isControllerId(controller.controllerId)
    )
}

export function claimLinkControllerId(search: string): string | null {
    const value = new URLSearchParams(search).get('controller')
    return isControllerId(value) ? value : null
}
