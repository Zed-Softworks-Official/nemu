import { useControllerFeature } from '@nemu/controller'

import { AutomationEditor } from '~/components/automation-editor'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function NewAutomationRoute() {
    const close = useCloseSheet()
    const supported = useControllerFeature('automations')
    return supported ? (
        <AutomationEditor onCancel={close} onSaved={close} />
    ) : null
}
