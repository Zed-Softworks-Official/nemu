import { MembershipRoleProvider } from '~/components/membership-role'
import { UpdateSheet } from '~/components/update-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function UpdateSheetRoute() {
    const close = useCloseRoute()
    return (
        <MembershipRoleProvider>
            <UpdateSheet onClose={close} />
        </MembershipRoleProvider>
    )
}
