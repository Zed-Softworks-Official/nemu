import type { ConvexReactClient } from 'convex/react'
import type { FunctionReference } from 'convex/server'

type RelayAcknowledgeArgs = { messageIds: string[]; reads?: number }

export type RelayAcknowledgeRef = FunctionReference<
    'mutation',
    'public',
    RelayAcknowledgeArgs,
    unknown
>

export function acknowledgeRelayResponses(
    convex: ConvexReactClient,
    acknowledge: RelayAcknowledgeRef,
    args: RelayAcknowledgeArgs
): void {
    void Promise.resolve()
        .then(() => convex.mutation(acknowledge, args))
        .catch(() => {})
}
