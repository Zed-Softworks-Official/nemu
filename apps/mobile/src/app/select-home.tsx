import { api, useConvexAuth, useQuery } from '@nemu/cloud'

import { SelectHomeScreen } from '~/components/select-home-screen'

export default function SelectHomeRoute() {
    const { isAuthenticated } = useConvexAuth()
    const invitations = useQuery(
        api.invitations.listMine,
        isAuthenticated ? {} : 'skip'
    )
    return <SelectHomeScreen invitations={invitations} />
}
