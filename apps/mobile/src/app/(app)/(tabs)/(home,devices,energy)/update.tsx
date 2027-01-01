import { MembershipRoleProvider } from '~/components/membership-role'
import { UpdateSheet } from '~/components/update-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function UpdateSheetRoute() {
    const close = useCloseSheet()
    return (
        <MembershipRoleProvider>
            <UpdateSheet onClose={close} />
        </MembershipRoleProvider>
    )
}
