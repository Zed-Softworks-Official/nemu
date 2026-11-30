import { api, useConvexAuth, useQuery } from '@nemu/cloud'

import { SelectHomeScreen } from '~/components/select-home-screen'

/**
 * Home selection, with the Account's pending Invitations so an invitee
 * with no Homes yet learns to accept at home (NEM-135).
 */
export default function SelectHomeRoute() {
    const { isAuthenticated } = useConvexAuth()
    const invitations = useQuery(
        api.invitations.listMine,
        isAuthenticated ? {} : 'skip'
    )
    return <SelectHomeScreen invitations={invitations} />
}
