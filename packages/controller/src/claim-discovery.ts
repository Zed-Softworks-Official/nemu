// Finding a Controller to claim (ADR-0044): the unclaimed Controllers
// Convex lists on this browser's network, and the one a claim link names.

import { ApiError } from '@nemu/protocol'
import { isControllerId } from '@nemu/protocol/relay-crypto'
import { z } from 'zod'

const onYourNetworkSchema = z.object({
    controllers: z.array(
        z.object({ controllerId: z.string(), name: z.string() })
    ),
})

export type ControllerOnYourNetwork = { controllerId: string; name: string }

/**
 * The Controllers waiting to be claimed on this browser's network, from
 * Convex's `GET /controllers/on-your-network`. A wrong entry cannot lead to
 * a claim: the link to it must still verify and be direct.
 */
export async function controllersOnYourNetwork(options: {
    /** The Convex site URL (`*.convex.site`). */
    siteUrl: string
    /** A Convex session token for the signed-in Account. */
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

/**
 * The Controller ID a claim link names (`/setup?controller=<id>`), or
 * `null` when it names none.
 */
export function claimLinkControllerId(search: string): string | null {
    const value = new URLSearchParams(search).get('controller')
    return isControllerId(value) ? value : null
}
